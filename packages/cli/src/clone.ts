import { Buffer } from "node:buffer";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  assertSafeWebhookUrl,
  type BundleFile,
  type CloneProvenanceOptions,
  DEFAULT_MAX_ARCHIVE_BYTES,
  extractTarGz,
  isLoredeskError,
  LoredeskError,
  type WebhookDnsLookup,
  walkMarkdownFiles,
} from "@loredesk/core";

export const CLONE_FETCH_TIMEOUT_MS = 30_000;
export const MAX_CLONE_REDIRECTS = 3;
export const DEFAULT_GITHUB_CODELOAD_BASE_URL = "https://codeload.github.com";

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;
const GITHUB_PREFIX_RE = /^github:/i;
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]+$/;
const GITHUB_REF_RE = /^[A-Za-z0-9._-]+$/;
const GITHUB_SUBPATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface GitHubCloneSource {
  owner: string;
  repo: string;
  ref?: string;
  subpath?: string;
  canonicalUrl: string;
  tarballUrl: string;
  keyPrefix: string;
}

export interface ResolveCloneSourceOptions {
  allowPrivate?: boolean;
  maxArchiveBytes?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  lookup?: WebhookDnsLookup;
  codeloadBaseUrl?: string;
}

export interface ResolvedCloneSource {
  kind: "url" | "github" | "archive" | "dir";
  resolvedSource: string;
  files: BundleFile[];
  provenance: CloneProvenanceOptions;
}

function validateGitHubOwner(owner: string, raw: string): void {
  if (!GITHUB_OWNER_RE.test(owner)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub owner '${owner}' in clone source '${raw}'`,
    );
  }
}

function validateGitHubRepo(repo: string, raw: string): void {
  if (!GITHUB_REPO_RE.test(repo) || repo === "." || repo === ".." || repo.includes("..")) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub repository '${repo}' in clone source '${raw}'`,
    );
  }
}

function validateGitHubRef(ref: string, raw: string): void {
  if (
    !GITHUB_REF_RE.test(ref) ||
    ref === "." ||
    ref === ".." ||
    ref.includes("..") ||
    ref.startsWith("-")
  ) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub ref '${ref}' in clone source '${raw}'`,
    );
  }
}

function validateGitHubSubpath(segments: readonly string[], raw: string): string | undefined {
  if (segments.length === 0) return undefined;
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.includes("..") ||
      !GITHUB_SUBPATH_SEGMENT_RE.test(segment)
    ) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Invalid GitHub subpath segment '${segment}' in clone source '${raw}'`,
      );
    }
  }
  return segments.join("/");
}

function buildGitHubCloneSource(
  owner: string,
  repo: string,
  ref: string | undefined,
  subpath: string | undefined,
  codeloadBaseUrl: string,
): GitHubCloneSource {
  const cleanBase = codeloadBaseUrl.replace(/\/+$/, "");
  const effectiveRef = ref ?? "HEAD";
  const tarballUrl = `${cleanBase}/${owner}/${repo}/tar.gz/${effectiveRef}`;
  const canonicalUrl =
    subpath !== undefined
      ? `https://github.com/${owner}/${repo}/tree/${effectiveRef}/${subpath}`
      : ref !== undefined
        ? `https://github.com/${owner}/${repo}/tree/${ref}`
        : `https://github.com/${owner}/${repo}`;
  const keyPrefix = `github:${owner}/${repo}${ref !== undefined ? `@${ref}` : ""}${subpath !== undefined ? `/${subpath}` : ""}`;

  return {
    owner,
    repo,
    ...(ref !== undefined ? { ref } : {}),
    ...(subpath !== undefined ? { subpath } : {}),
    canonicalUrl,
    tarballUrl,
    keyPrefix,
  };
}

/**
 * Parses a GitHub shorthand (`github:owner/repo[@ref][/subpath]`) or GitHub repository URL
 * (`https://github.com/owner/repo[/tree/<ref>[/<subpath>]]`).
 * Returns `undefined` if `raw` is not a GitHub clone reference; throws `LoredeskError("INVALID_INPUT")`
 * if it looks like a GitHub reference but is malformed or contains traversal segments.
 */
export function parseGitHubCloneSource(
  raw: string,
  codeloadBaseUrl = DEFAULT_GITHUB_CODELOAD_BASE_URL,
): GitHubCloneSource | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;

  if (trimmed.includes("\0")) {
    throw new LoredeskError("INVALID_INPUT", "Clone source must not contain NUL bytes");
  }

  if (GITHUB_PREFIX_RE.test(trimmed)) {
    const rest = trimmed.slice("github:".length);
    if (
      rest === "" ||
      rest.startsWith("/") ||
      /\s/.test(rest) ||
      rest.includes("\\") ||
      rest.includes("?") ||
      rest.includes("#")
    ) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Invalid GitHub clone source '${raw}': expected github:owner/repo[@ref][/subpath]`,
      );
    }
    const withoutTrailingSlash = rest.endsWith("/") ? rest.slice(0, -1) : rest;
    const segments = withoutTrailingSlash.split("/");
    if (segments.length < 2) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Invalid GitHub clone source '${raw}': expected github:owner/repo[@ref][/subpath]`,
      );
    }
    const owner = segments[0] ?? "";
    const repoPart = segments[1] ?? "";
    const subpathSegments = segments.slice(2);

    const atIndex = repoPart.indexOf("@");
    let repo: string;
    let ref: string | undefined;
    if (atIndex !== -1) {
      if (repoPart.indexOf("@", atIndex + 1) !== -1) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Invalid GitHub clone source '${raw}': unexpected multiple '@' characters`,
        );
      }
      repo = repoPart.slice(0, atIndex);
      ref = repoPart.slice(atIndex + 1);
      if (ref === "") {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Invalid GitHub clone source '${raw}': ref after '@' must not be empty`,
        );
      }
      validateGitHubRef(ref, raw);
    } else {
      repo = repoPart;
    }

    validateGitHubOwner(owner, raw);
    validateGitHubRepo(repo, raw);
    const subpath = validateGitHubSubpath(subpathSegments, raw);
    return buildGitHubCloneSource(owner, repo, ref, subpath, codeloadBaseUrl);
  }

  if (!/^https?:\/\//i.test(trimmed)) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (parsed.hostname.toLowerCase() !== "github.com") {
    return undefined;
  }

  // Allow direct archive URLs hosted on github.com to fall through to regular archive cloning.
  const lowerPath = parsed.pathname.toLowerCase();
  if (lowerPath.endsWith(".tar.gz") || lowerPath.endsWith(".tgz")) {
    return undefined;
  }

  if (parsed.protocol !== "https:") {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub clone URL '${raw}': GitHub URLs must use https:`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub clone URL '${raw}': URL must not include credentials`,
    );
  }
  if (
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    /\s/.test(trimmed)
  ) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub clone URL '${raw}': query strings, fragments, and whitespace are not allowed`,
    );
  }

  // Inspect the raw path before URL normalization so `..` or encoded traversal cannot be silently collapsed.
  const schemeEnd = trimmed.indexOf("://");
  const afterHostStart = trimmed.indexOf("/", schemeEnd + 3);
  const rawPath = afterHostStart === -1 ? "" : trimmed.slice(afterHostStart);
  if (rawPath.includes("\\") || /%2e|%2f|%5c|%00/i.test(rawPath)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub clone URL '${raw}': path contains disallowed characters or encoding`,
    );
  }

  const trimmedRawPath = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = trimmedRawPath === "" ? [] : trimmedRawPath.split("/");
  if (segments.length < 2) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub clone URL '${raw}': expected https://github.com/owner/repo[/tree/<ref>[/<subpath>]]`,
    );
  }

  const owner = segments[0] ?? "";
  const repo = segments[1] ?? "";
  validateGitHubOwner(owner, raw);
  validateGitHubRepo(repo, raw);

  if (segments.length === 2) {
    return buildGitHubCloneSource(owner, repo, undefined, undefined, codeloadBaseUrl);
  }

  if (segments[2] !== "tree" || segments.length < 4) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub clone URL '${raw}': expected https://github.com/owner/repo[/tree/<ref>[/<subpath>]]`,
    );
  }

  const ref = segments[3] ?? "";
  validateGitHubRef(ref, raw);
  const subpath = validateGitHubSubpath(segments.slice(4), raw);
  return buildGitHubCloneSource(owner, repo, ref, subpath, codeloadBaseUrl);
}

/**
 * Validates and normalizes a remote `loredesk clone` URL to its public OKF `.tar.gz` bundle URL.
 * Strictly requires `http:` or `https:` without embedded credentials.
 * Direct `.tar.gz` / `.tgz` URLs are kept as-is; base desk URLs strip trailing `/p` or `/p/`
 * and slashes, reject query/fragment strings, and append `/p/bundle.tar.gz`.
 */
export function normalizeCloneBundleUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error("Invalid clone URL: URL must not be empty");
  }
  if (trimmed.includes("\0")) {
    throw new Error("Invalid clone URL: URL must not contain NUL bytes");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid clone URL '${raw}': expected an http:// or https:// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid clone URL '${raw}': protocol must be http: or https:`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`Invalid clone URL '${raw}': URL must not include credentials`);
  }

  const lowerPath = parsed.pathname.toLowerCase();
  if (lowerPath.endsWith(".tar.gz") || lowerPath.endsWith(".tgz")) {
    return parsed.toString();
  }

  if (
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(
      `Invalid clone URL '${raw}': base desk URL must not include a query string or fragment`,
    );
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname === "/p") {
    pathname = "";
  } else if (pathname.endsWith("/p")) {
    pathname = pathname.slice(0, -"/p".length).replace(/\/+$/, "");
  }
  return `${parsed.origin}${pathname}/p/bundle.tar.gz`;
}

async function assertSafeCloneUrl(
  rawUrl: string,
  options: { allowPrivate: boolean; lookup?: WebhookDnsLookup },
): Promise<void> {
  try {
    await assertSafeWebhookUrl(rawUrl, {
      allowPrivate: options.allowPrivate,
      requireHttps: !options.allowPrivate,
      ...(options.lookup !== undefined ? { lookup: options.lookup } : {}),
    });
  } catch (error) {
    if (isLoredeskError(error)) {
      const message = error.message
        .replace(/^Webhook URL/, "Clone URL")
        .replace(/^Webhook hostname/, "Clone hostname")
        .replace(/^Failed to resolve webhook hostname/, "Failed to resolve clone hostname")
        .replace(
          "LOREDESK_WEBHOOK_ALLOW_PRIVATE=1",
          "--allow-private or LOREDESK_CLONE_ALLOW_PRIVATE=1",
        );
      throw new LoredeskError(error.code, message, error.details);
    }
    throw error;
  }
}

/**
 * Fetches a remote archive with SSRF validation (re-validated on every redirect hop),
 * manual redirect limit (max 3), timeout, and streaming byte cap.
 */
export async function fetchSafeCloneBytes(
  url: string,
  options: {
    maxBytes?: number;
    allowPrivate?: boolean;
    timeoutMs?: number;
    fetch?: typeof globalThis.fetch;
    lookup?: WebhookDnsLookup;
  } = {},
): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const allowPrivate = options.allowPrivate ?? false;
  const timeoutMs = options.timeoutMs ?? CLONE_FETCH_TIMEOUT_MS;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  let currentUrl = url;
  let response: Response | undefined;

  for (let hop = 0; hop <= MAX_CLONE_REDIRECTS; hop += 1) {
    await assertSafeCloneUrl(currentUrl, {
      allowPrivate,
      ...(options.lookup !== undefined ? { lookup: options.lookup } : {}),
    });

    try {
      response = await fetchImpl(currentUrl, {
        headers: { accept: "application/gzip, application/octet-stream" },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to fetch bundle from '${currentUrl}': ${reason}`);
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      if (!location || location.trim() === "") {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Redirect from '${currentUrl}' is missing a Location header`,
        );
      }
      if (hop >= MAX_CLONE_REDIRECTS) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Too many redirects (max ${MAX_CLONE_REDIRECTS}) while fetching '${url}'`,
        );
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Invalid redirect target '${location}' from '${currentUrl}'`,
        );
      }
      currentUrl = nextUrl;
      continue;
    }

    break;
  }

  if (!response) {
    throw new Error(`Failed to fetch bundle from '${url}'`);
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Failed to fetch bundle from '${currentUrl}': HTTP ${response.status}`);
  }

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
    const declared = Number(contentLengthHeader.trim());
    if (declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new LoredeskError(
        "INVALID_INPUT",
        `Remote bundle '${currentUrl}' exceeds maximum size (${maxBytes} bytes)`,
      );
    }
  }

  if (response.body === null) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Remote bundle '${currentUrl}' exceeds maximum size (${maxBytes} bytes)`,
      );
    }
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new LoredeskError(
          "INVALID_INPUT",
          `Remote bundle '${currentUrl}' exceeds maximum size (${maxBytes} bytes)`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks);
}

/**
 * Extracts a GitHub codeload `.tar.gz` archive, strips its single top-level `<repo>-<sha>/`
 * directory prefix, filters to `subpath` when requested, and keeps only Markdown (`.md`) files.
 */
export function extractGitHubArchiveFiles(
  archiveBytes: Uint8Array,
  options: { subpath?: string; repoLabel: string },
): BundleFile[] {
  const rawFiles = extractTarGz(archiveBytes);
  if (rawFiles.length === 0) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `GitHub archive for '${options.repoLabel}' contains no files`,
    );
  }

  // Strip the single top-level `<repo>-<sha>/` prefix shared by all GitHub archive entries.
  const firstSlash = rawFiles[0]?.path.indexOf("/") ?? -1;
  const candidatePrefix = firstSlash > 0 ? rawFiles[0]?.path.slice(0, firstSlash + 1) : undefined;
  const hasCommonTopPrefix =
    candidatePrefix !== undefined && rawFiles.every((f) => f.path.startsWith(candidatePrefix));

  const strippedFiles: BundleFile[] = rawFiles
    .map((file) => ({
      path: hasCommonTopPrefix ? file.path.slice(candidatePrefix.length) : file.path,
      content: file.content,
    }))
    .filter((file) => file.path !== "");

  const subpathPrefix = options.subpath !== undefined ? `${options.subpath}/` : undefined;
  const markdownFiles: BundleFile[] = [];

  for (const file of strippedFiles) {
    let relPath = file.path;
    if (subpathPrefix !== undefined) {
      if (!relPath.startsWith(subpathPrefix)) continue;
      relPath = relPath.slice(subpathPrefix.length);
      if (relPath === "") continue;
    }
    if (!relPath.toLowerCase().endsWith(".md")) continue;
    markdownFiles.push({ path: relPath, content: file.content });
  }

  if (markdownFiles.length === 0) {
    if (options.subpath !== undefined) {
      throw new LoredeskError(
        "NOT_FOUND",
        `Subpath '${options.subpath}' in '${options.repoLabel}' contains no Markdown files`,
      );
    }
    throw new LoredeskError(
      "INVALID_INPUT",
      `No Markdown files found in GitHub archive '${options.repoLabel}'`,
    );
  }

  markdownFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return markdownFiles;
}

/**
 * Resolves any `loredesk clone <source>` input (GitHub repo/subpath, public desk URL,
 * local `.tar.gz`/`.tgz` archive, or local OKF directory) into bundle files and provenance.
 */
export async function resolveCloneSource(
  source: string,
  options: ResolveCloneSourceOptions = {},
): Promise<ResolvedCloneSource> {
  const trimmed = source.trim();
  if (trimmed === "") {
    throw new LoredeskError("INVALID_INPUT", "Clone source must not be empty");
  }
  if (trimmed.includes("\0")) {
    throw new LoredeskError("INVALID_INPUT", "Clone source must not contain NUL bytes");
  }

  const maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const allowPrivate = options.allowPrivate ?? false;

  // 1. GitHub repository OKF bundle (`github:owner/repo[@ref][/subpath]` or `https://github.com/...`)
  const github = parseGitHubCloneSource(trimmed, options.codeloadBaseUrl);
  if (github !== undefined) {
    const archiveBytes = await fetchSafeCloneBytes(github.tarballUrl, {
      maxBytes: maxArchiveBytes,
      allowPrivate,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.lookup !== undefined ? { lookup: options.lookup } : {}),
    });
    const files = extractGitHubArchiveFiles(archiveBytes, {
      ...(github.subpath !== undefined ? { subpath: github.subpath } : {}),
      repoLabel: `${github.owner}/${github.repo}`,
    });
    return {
      kind: "github",
      resolvedSource: github.canonicalUrl,
      files,
      provenance: {
        source: "loredesk-clone",
        keyPrefix: github.keyPrefix,
        sourceUrl: github.canonicalUrl,
        ...(github.subpath !== undefined ? { sourcePath: github.subpath } : {}),
      },
    };
  }

  // 2. Remote URL (also catches disallowed schemes like file:, javascript:, data:, ftp:)
  if (URL_SCHEME_RE.test(trimmed)) {
    const bundleUrl = normalizeCloneBundleUrl(trimmed);
    const archiveBytes = await fetchSafeCloneBytes(bundleUrl, {
      maxBytes: maxArchiveBytes,
      allowPrivate,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.lookup !== undefined ? { lookup: options.lookup } : {}),
    });
    const files = extractTarGz(archiveBytes);
    return {
      kind: "url",
      resolvedSource: bundleUrl,
      files,
      provenance: {
        source: "loredesk-clone",
        keyPrefix: bundleUrl,
        sourceUrl: bundleUrl,
      },
    };
  }

  // 3. Local filesystem directory or `.tar.gz`/`.tgz` archive
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(trimmed);
  } catch {
    throw new Error(`Clone source not found: '${source}'`);
  }

  if (info.isDirectory()) {
    const files = await walkMarkdownFiles(trimmed, { rejectEscapingSymlinks: true });
    return {
      kind: "dir",
      resolvedSource: trimmed,
      files,
      provenance: {
        source: "loredesk-clone",
        keyPrefix: `dir:${resolve(trimmed)}`,
      },
    };
  }

  if (info.isFile()) {
    if (info.size > maxArchiveBytes) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Archive '${source}' exceeds maximum size (${maxArchiveBytes} bytes)`,
      );
    }
    const archiveBytes = await readFile(trimmed);
    const files = extractTarGz(archiveBytes);
    return {
      kind: "archive",
      resolvedSource: trimmed,
      files,
      provenance: {
        source: "loredesk-clone",
        keyPrefix: `archive:${resolve(trimmed)}`,
      },
    };
  }

  throw new Error(`Unsupported clone source: '${source}'`);
}
