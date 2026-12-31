import { Buffer } from "node:buffer";
import { isIP } from "node:net";
import { LoredeskError } from "../errors.js";
import { classifyIpAddress, isBlockedWebhookIp } from "../webhooks/ssrf.js";

export type GitRemoteKind = "https" | "ssh" | "scp" | "local";

export interface ValidateGitRemoteUrlOptions {
  /** Allow `file://` URLs and local filesystem paths (default: false). */
  allowLocalRemote?: boolean;
  /** Allow loopback and private IP/hostname targets over https/ssh (default: false). */
  allowPrivate?: boolean;
}

export interface ValidatedGitRemoteUrl {
  url: string;
  kind: GitRemoteKind;
}

const SCP_REMOTE_RE =
  /^([A-Za-z0-9._-]+)@([A-Za-z0-9][A-Za-z0-9.-]*):([A-Za-z0-9._~/-][A-Za-z0-9._~/@-]*)$/;
const PSEUDO_PROTOCOL_RE = /^[A-Za-z0-9+.-]+::/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const BRANCH_FORBIDDEN_CHARS_RE = /[\s~^:?*[\]\\]/;

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasDisallowedCommitMessageControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x0a) continue; // Allow LF for multi-line commit messages
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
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

function hasAuthorityCredentialsMarker(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) return false;
  const rest = rawUrl.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  return authority.includes("@");
}

function assertAllowedHost(hostname: string, allowPrivateOrLocal: boolean): void {
  const bareHost = normalizeBareHostname(hostname);
  if (bareHost === "" || bareHost.startsWith("-")) {
    throw new LoredeskError("INVALID_INPUT", "Git remote URL must include a valid hostname");
  }
  if (isLocalhostHostname(bareHost) && !allowPrivateOrLocal) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git remote URL targeting localhost or .local is blocked (enable allow_private or allow_local_remote to permit local targets)",
    );
  }
  if (isIP(bareHost) !== 0) {
    if (isBlockedWebhookIp(bareHost, allowPrivateOrLocal)) {
      const kind = classifyIpAddress(bareHost) ?? "disallowed";
      throw new LoredeskError(
        "INVALID_INPUT",
        `Git remote URL targeting ${kind} IP address is blocked`,
      );
    }
  }
}

/**
 * Strictly validates a Git remote URL against option injection, dangerous git pseudo-protocols,
 * embedded credentials, and SSRF / unauthorized local remote access.
 */
export function validateGitRemoteUrl(
  rawUrl: string,
  options: ValidateGitRemoteUrlOptions = {},
): ValidatedGitRemoteUrl {
  const allowLocalRemote = options.allowLocalRemote === true;
  const allowPrivate = options.allowPrivate === true;
  const allowPrivateOrLocal = allowPrivate || allowLocalRemote;

  if (typeof rawUrl !== "string") {
    throw new LoredeskError("INVALID_INPUT", "Git remote URL must be a string");
  }
  if (hasAsciiControlChars(rawUrl)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git remote URL must not contain NUL, newline, or control characters",
    );
  }

  const trimmed = rawUrl.trim();
  if (trimmed === "" || trimmed !== rawUrl) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git remote URL must be non-empty without leading or trailing whitespace",
    );
  }
  if (trimmed.length > 2048) {
    throw new LoredeskError("INVALID_INPUT", "Git remote URL exceeds maximum length of 2048");
  }
  if (trimmed.startsWith("-")) {
    throw new LoredeskError("INVALID_INPUT", "Git remote URL must not start with '-'");
  }

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("ext::") ||
    lower.startsWith("fd::") ||
    lower.startsWith("git::") ||
    PSEUDO_PROTOCOL_RE.test(trimmed)
  ) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git remote pseudo-protocols (such as ext::, fd::, git::) are forbidden",
    );
  }

  if (
    lower.startsWith("http://") ||
    lower.startsWith("ftp://") ||
    lower.startsWith("ftps://") ||
    lower.startsWith("git://")
  ) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Insecure Git remote protocol is not allowed; use https:// or ssh://",
    );
  }

  if (lower.startsWith("https://")) {
    if (/\s/.test(trimmed)) {
      throw new LoredeskError("INVALID_INPUT", "Git remote URL must not contain whitespace");
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new LoredeskError("INVALID_INPUT", "Git remote URL is malformed");
    }
    if (parsed.protocol !== "https:") {
      throw new LoredeskError("INVALID_INPUT", "Git remote URL must use https://");
    }
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      hasAuthorityCredentialsMarker(trimmed)
    ) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Git remote URL must not contain embedded credentials; pass auth_token separately",
      );
    }
    assertAllowedHost(parsed.hostname, allowPrivateOrLocal);
    return { url: trimmed, kind: "https" };
  }

  if (lower.startsWith("ssh://")) {
    if (/\s/.test(trimmed)) {
      throw new LoredeskError("INVALID_INPUT", "Git remote URL must not contain whitespace");
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new LoredeskError("INVALID_INPUT", "Git ssh:// remote URL is malformed");
    }
    if (parsed.protocol !== "ssh:") {
      throw new LoredeskError("INVALID_INPUT", "Git remote URL must use ssh://");
    }
    if (parsed.password !== "") {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Git ssh:// remote URL must not contain an embedded password",
      );
    }
    if (parsed.username.startsWith("-")) {
      throw new LoredeskError("INVALID_INPUT", "Git ssh:// username must not start with '-'");
    }
    assertAllowedHost(parsed.hostname, allowPrivateOrLocal);
    if (parsed.pathname === "" || parsed.pathname === "/" || parsed.pathname.startsWith("/-")) {
      throw new LoredeskError("INVALID_INPUT", "Git ssh:// remote URL must include a valid path");
    }
    return { url: trimmed, kind: "ssh" };
  }

  if (lower.startsWith("file://")) {
    if (!allowLocalRemote) {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Local Git remotes (file://) are disabled; enable allow_local_remote to permit local repositories",
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new LoredeskError("INVALID_INPUT", "Git file:// remote URL is malformed");
    }
    if (parsed.protocol !== "file:") {
      throw new LoredeskError("INVALID_INPUT", "Git file:// remote URL is malformed");
    }
    if (parsed.pathname === "" || parsed.pathname === "/") {
      throw new LoredeskError("INVALID_INPUT", "Git file:// remote URL must include a path");
    }
    return { url: trimmed, kind: "local" };
  }

  // Reject any other explicit URL scheme (e.g. javascript://, data://, gopher://)
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Unsupported Git remote protocol; use https://, ssh://, or SCP-style git@host:path",
    );
  }

  // SCP-style git@host:org/repo.git
  const scpMatch = SCP_REMOTE_RE.exec(trimmed);
  if (scpMatch !== null) {
    const [, user, host, repoPath] = scpMatch;
    if (
      user === undefined ||
      host === undefined ||
      repoPath === undefined ||
      user.startsWith("-") ||
      host.startsWith("-") ||
      repoPath.startsWith("-") ||
      repoPath.includes("..")
    ) {
      throw new LoredeskError("INVALID_INPUT", "Invalid SCP-style Git remote URL");
    }
    assertAllowedHost(host, allowPrivateOrLocal);
    return { url: trimmed, kind: "scp" };
  }

  // Local filesystem path (only permitted when allowLocalRemote is true)
  if (!allowLocalRemote) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Local filesystem Git remotes are disabled; use https://, ssh://, git@host:path, or enable allow_local_remote",
    );
  }

  return { url: trimmed, kind: "local" };
}

/**
 * Validates a Git branch name against `git check-ref-format` rules and option injection.
 */
export function validateGitBranch(branch: string): string {
  if (typeof branch !== "string" || branch.length === 0) {
    throw new LoredeskError("INVALID_INPUT", "Git branch must be a non-empty string");
  }
  if (branch.length > 255) {
    throw new LoredeskError("INVALID_INPUT", "Git branch exceeds maximum length of 255 characters");
  }
  if (hasAsciiControlChars(branch)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git branch must not contain NUL or ASCII control characters",
    );
  }
  if (
    branch === "@" ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.startsWith(".") ||
    branch.endsWith(".") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    BRANCH_FORBIDDEN_CHARS_RE.test(branch)
  ) {
    throw new LoredeskError("INVALID_INPUT", `Invalid Git branch name: '${branch}'`);
  }

  const segments = branch.split("/");
  for (const segment of segments) {
    if (
      segment === "" ||
      segment.startsWith(".") ||
      segment.endsWith(".") ||
      segment.endsWith(".lock")
    ) {
      throw new LoredeskError("INVALID_INPUT", `Invalid Git branch name: '${branch}'`);
    }
  }
  return branch;
}

/**
 * Validates and normalizes a relative subdirectory path within the Git repository.
 * Empty string (`""`) targets the repository root.
 */
export function validateGitSubdir(subdir: string): string {
  if (typeof subdir !== "string") {
    throw new LoredeskError("INVALID_INPUT", "Git subdir must be a string");
  }
  if (hasAsciiControlChars(subdir)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git subdir must not contain NUL or control characters",
    );
  }
  if (subdir === "") return "";
  if (subdir.includes("\\")) {
    throw new LoredeskError("INVALID_INPUT", "Git subdir must use '/' separators, not '\\'");
  }
  if (subdir.startsWith("/") || WINDOWS_DRIVE_RE.test(subdir)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git subdir must be a relative path inside the repository",
    );
  }

  const normalized = subdir.replace(/\/+$/, "");
  if (normalized === "") return "";
  if (normalized.length > 512) {
    throw new LoredeskError("INVALID_INPUT", "Git subdir exceeds maximum length of 512 characters");
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || segment.toLowerCase() === ".git") {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Git subdir contains forbidden path segment: '${subdir}'`,
      );
    }
  }
  return normalized;
}

/**
 * Validates a relative bundle file path before writing inside the checked-out repository.
 */
export function validateBundleRelativePath(relPath: string): string {
  if (typeof relPath !== "string" || relPath === "") {
    throw new LoredeskError("INVALID_INPUT", "Bundle file path must be non-empty");
  }
  if (
    hasAsciiControlChars(relPath) ||
    relPath.includes("\\") ||
    relPath.startsWith("/") ||
    WINDOWS_DRIVE_RE.test(relPath)
  ) {
    throw new LoredeskError("INVALID_INPUT", `Invalid bundle file path: '${relPath}'`);
  }
  const segments = relPath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || segment.toLowerCase() === ".git") {
      throw new LoredeskError("INVALID_INPUT", `Forbidden bundle file path: '${relPath}'`);
    }
  }
  return relPath;
}

/**
 * Validates Git commit author name and email.
 */
export function validateGitAuthor(name: string, email: string): { name: string; email: string } {
  if (typeof name !== "string" || typeof email !== "string") {
    throw new LoredeskError("INVALID_INPUT", "Git commit author name and email must be strings");
  }
  const trimmedName = name.trim();
  const trimmedEmail = email.trim();
  if (trimmedName === "" || trimmedName.length > 200) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git commit author name must be between 1 and 200 characters",
    );
  }
  if (hasAsciiControlChars(trimmedName) || trimmedName.includes("<") || trimmedName.includes(">")) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git commit author name must not contain control characters, '<', or '>'",
    );
  }
  if (trimmedEmail === "" || trimmedEmail.length > 254) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git commit author email must be between 1 and 254 characters",
    );
  }
  if (
    hasAsciiControlChars(trimmedEmail) ||
    /\s/.test(trimmedEmail) ||
    trimmedEmail.includes("<") ||
    trimmedEmail.includes(">")
  ) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git commit author email must not contain whitespace, control characters, '<', or '>'",
    );
  }
  return { name: trimmedName, email: trimmedEmail };
}

/**
 * Validates a Git commit message.
 */
export function validateCommitMessage(message: string): string {
  if (typeof message !== "string") {
    throw new LoredeskError("INVALID_INPUT", "Git commit message must be a string");
  }
  const trimmed = message.trim();
  if (trimmed === "" || trimmed.length > 500) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git commit message must be between 1 and 500 characters",
    );
  }
  if (hasDisallowedCommitMessageControlChars(trimmed)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Git commit message must not contain NUL or control characters",
    );
  }
  return trimmed;
}

/**
 * Redacts Git credentials, auth tokens (literal, URL-encoded, and Base64 Basic auth forms),
 * embedded URL userinfo, and Authorization headers from arbitrary text.
 */
export function redactGitCredentials(
  text: string,
  secretTokens: readonly (string | null | undefined)[] = [],
): string {
  let out = text;

  const variants: string[] = [];
  for (const rawToken of secretTokens) {
    if (typeof rawToken !== "string" || rawToken.length === 0) continue;
    variants.push(rawToken);
    const encoded = encodeURIComponent(rawToken);
    if (encoded !== rawToken) variants.push(encoded);
    variants.push(Buffer.from(`x-access-token:${rawToken}`, "utf8").toString("base64"));
    variants.push(Buffer.from(`:${rawToken}`, "utf8").toString("base64"));
  }
  // Sort longest first so shorter substrings do not partially corrupt longer secrets.
  variants.sort((a, b) => b.length - a.length);
  for (const secret of variants) {
    if (secret.length > 0 && out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }

  out = out.replace(/(https?:\/\/)([^@\s/]+)@/gi, "$1[REDACTED]@");
  out = out.replace(/(Authorization:\s*(?:Basic|Bearer)\s+)\S+/gi, "$1[REDACTED]");
  return out;
}
