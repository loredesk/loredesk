import { isIP } from "node:net";
import { LoredeskError } from "../errors.js";
import {
  classifyIpAddress,
  defaultWebhookDnsLookup,
  type PinnedAddress,
  type ResolvedAddress,
  type WebhookDnsLookup,
} from "../webhooks/ssrf.js";

export interface ValidateSleepTestUrlOptions {
  /**
   * When true, permits non-loopback private/CGNAT addresses (`10/8`, `172.16/12`, `192.168/16`,
   * `100.64/10`, `fc00::/7`). Cloud metadata (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`),
   * unspecified, multicast, and reserved addresses remain strictly blocked.
   */
  allowPrivate?: boolean;
  /** Injectable DNS resolver for testing SSRF / DNS rebinding scenarios. */
  lookup?: WebhookDnsLookup;
}

export interface SafeSleepTestUrlResult {
  url: URL;
  addresses: readonly PinnedAddress[];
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

/**
 * Checks whether an IPv6 literal is AWS IMDSv2 metadata address `fd00:ec2::254`.
 */
function isAwsIpv6MetadataIp(rawIp: string): boolean {
  const bare = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (bare === "" || !bare.includes(":") || bare.includes("%") || bare.includes(".")) {
    return false;
  }
  const halves = bare.split("::");
  if (halves.length > 2) return false;
  const parsePart = (part: string): number[] | null => {
    if (part === "") return [];
    const tokens = part.split(":");
    const nums: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      nums.push(Number.parseInt(token, 16));
    }
    return nums;
  };
  let groups: number[] | null = null;
  if (halves.length === 1) {
    const parsed = parsePart(halves[0] ?? "");
    groups = parsed !== null && parsed.length === 8 ? parsed : null;
  } else {
    const left = parsePart(halves[0] ?? "");
    const right = parsePart(halves[1] ?? "");
    if (left !== null && right !== null) {
      const missing = 8 - (left.length + right.length);
      if (missing >= 1) {
        groups = [...left, ...new Array<number>(missing).fill(0), ...right];
      }
    }
  }
  if (groups === null) return false;
  return (
    groups[0] === 0xfd00 &&
    groups[1] === 0x0ec2 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0x0254
  );
}

/**
 * Returns true if the resolved IP must be blocked for Sleep / Embeddings LLM connection tests.
 * - `public` and `loopback` (127/8, ::1) are always permitted so local Ollama works.
 * - `link_local` (169.254/16, fe80::/10), AWS IPv6 metadata (`fd00:ec2::254`),
 *   `unspecified` (0.0.0.0/8, ::), `multicast`, and `reserved` are ALWAYS blocked.
 * - Non-loopback `private` and `cgnat` are blocked unless `allowPrivate` is true.
 */
export function isBlockedSleepTestIp(rawIp: string, allowPrivate = false): boolean {
  if (isAwsIpv6MetadataIp(rawIp)) return true;
  const kind = classifyIpAddress(rawIp);
  if (kind === null) return true;
  if (kind === "public" || kind === "loopback") return false;
  if (allowPrivate && (kind === "private" || kind === "cgnat")) {
    return false;
  }
  return true;
}

/**
 * Synchronous URL syntax check for LLM / Embeddings base URLs stored in the local vault.
 * Allows only `http:` and `https:` without whitespace or embedded credentials.
 */
export function validateVaultEndpointUrlSyntax(rawUrl: string, label = "Base URL"): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0 || /\s/.test(rawUrl.trim())) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `${label} must be a valid http(s) URL without whitespace`,
    );
  }
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LoredeskError("INVALID_INPUT", `${label} is malformed`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LoredeskError("INVALID_INPUT", `${label} must use http or https protocol`);
  }
  if (parsed.username !== "" || parsed.password !== "" || hasAuthorityCredentialsMarker(trimmed)) {
    throw new LoredeskError("INVALID_INPUT", `${label} must not contain embedded credentials`);
  }
  const bareHost = normalizeBareHostname(parsed.hostname);
  if (bareHost === "") {
    throw new LoredeskError("INVALID_INPUT", `${label} must include a hostname`);
  }
  return parsed;
}

/**
 * SSRF-hardened URL validator for Sleep Mode and Embeddings connection tests.
 * Allows loopback (`localhost`, `127.0.0.1`, `::1`) so local Ollama works out of the box,
 * while blocking cloud metadata, link-local, unspecified, multicast, reserved, and
 * (unless `allowPrivate: true`) non-loopback private/CGNAT addresses across all resolved DNS IPs.
 */
export async function validateSleepTestUrl(
  rawUrl: string,
  options: ValidateSleepTestUrlOptions = {},
): Promise<SafeSleepTestUrlResult> {
  const allowPrivate = options.allowPrivate ?? false;
  const lookup = options.lookup ?? defaultWebhookDnsLookup;
  const parsed = validateVaultEndpointUrlSyntax(rawUrl, "Provider base URL");
  const bareHost = normalizeBareHostname(parsed.hostname);

  const ipFamily = isIP(bareHost);
  if (ipFamily !== 0) {
    if (isBlockedSleepTestIp(bareHost, allowPrivate)) {
      const kind = isAwsIpv6MetadataIp(bareHost)
        ? "metadata"
        : (classifyIpAddress(bareHost) ?? "disallowed");
      throw new LoredeskError(
        "INVALID_INPUT",
        `Provider base URL targeting ${kind} IP address is blocked`,
      );
    }
    return {
      url: parsed,
      addresses: [{ address: bareHost, family: ipFamily === 6 ? 6 : 4 }],
    };
  }

  let resolved: readonly ResolvedAddress[];
  try {
    resolved = await lookup(bareHost);
  } catch {
    throw new LoredeskError("INVALID_INPUT", `Failed to resolve provider hostname '${bareHost}'`);
  }

  if (resolved.length === 0) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Provider hostname '${bareHost}' resolved to no addresses`,
    );
  }

  const addresses: PinnedAddress[] = [];
  for (const entry of resolved) {
    const bareAddress = entry.address.trim().replace(/^\[|\]$/g, "");
    if (isBlockedSleepTestIp(bareAddress, allowPrivate)) {
      const kind = isAwsIpv6MetadataIp(bareAddress)
        ? "metadata"
        : (classifyIpAddress(bareAddress) ?? "disallowed");
      throw new LoredeskError(
        "INVALID_INPUT",
        `Provider hostname '${bareHost}' resolved to blocked ${kind} IP address`,
      );
    }
    const detectedFamily = isIP(bareAddress);
    if (detectedFamily !== 4 && detectedFamily !== 6) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Provider hostname '${bareHost}' resolved to invalid IP address`,
      );
    }
    addresses.push({ address: bareAddress, family: detectedFamily });
  }

  return { url: parsed, addresses };
}
