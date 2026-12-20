import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import { LoredeskError } from "../errors.js";
import { type ConceptDocument, serializeConceptFile } from "../frontmatter.js";
import { MAX_CONCEPT_ID_LENGTH } from "../ids.js";
import { type BundleFile, DEFAULT_CONCEPT_TYPE, type ImportWarning } from "../okf/types.js";
import {
  clampConceptId,
  classifyUrlScheme,
  rewriteMarkdownLinksLinear,
  slugifySegment,
  stripDangerousHtmlInMarkdown,
  stripUnsafeMarkdownLinks,
  transformOutsideCode,
} from "./common.js";
import { buildProvenance, redactSecrets, sha256Prefixed } from "./provenance.js";
import {
  type ConverterResult,
  type ConvertOptions,
  type GitHubImportMode,
  type GitHubImportOptions,
  type GitHubIssueRecord,
  type GitHubIssueStateFilter,
  MAX_SOURCE_FILE_BYTES,
} from "./types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_API_BASE_URL = "https://api.github.com";
const DEFAULT_MAX_ISSUES = 2000;
const PAGE_SIZE = 100;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;
const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const GITHUB_HTML_URL_RE = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\//i;
const LINK_NEXT_RE = /<([^>]+)>;\s*rel="next"/i;
const BARE_URL_RE = /https?:\/\/[^\s<>()]+/gi;
const ISSUE_REF_RE = /#(\d+)\b/g;

function validateGitHubSegment(value: string, label: "owner" | "repo"): string {
  if (
    value === "" ||
    value === "." ||
    value === ".." ||
    value.includes("..") ||
    !SEGMENT_RE.test(value)
  ) {
    throw new LoredeskError("INVALID_INPUT", `Invalid GitHub ${label} '${value}'`, {
      [label]: value,
    });
  }
  return value;
}

/**
 * Parses a GitHub repository reference in `owner/repo`, `github:owner/repo`, or
 * `https://github.com/owner/repo` form, strictly validating owner and repo names.
 */
export function parseGitHubRepoRef(input: string): { owner: string; repo: string } {
  const trimmed = input.trim();
  if (trimmed === "" || trimmed.includes("\0") || /[\s?#\\@]/.test(trimmed)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub repository reference '${redactSecrets(trimmed)}'`,
    );
  }

  let pair = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Invalid GitHub repository URL '${redactSecrets(trimmed)}'`,
      );
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname.toLowerCase() !== "github.com" ||
      parsed.port !== "" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Invalid GitHub repository URL '${redactSecrets(trimmed)}' (expected https://github.com/owner/repo)`,
      );
    }
    const cleanPath = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
    pair = cleanPath.endsWith(".git") ? cleanPath.slice(0, -4) : cleanPath;
  } else if (trimmed.toLowerCase().startsWith("github:")) {
    pair = trimmed.slice("github:".length);
  }

  const parts = pair.split("/");
  if (parts.length !== 2) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub repository reference '${redactSecrets(trimmed)}' (expected owner/repo, github:owner/repo, or https://github.com/owner/repo)`,
    );
  }

  const owner = validateGitHubSegment(parts[0] ?? "", "owner");
  const repo = validateGitHubSegment(parts[1] ?? "", "repo");
  return { owner, repo };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateIssueRecord(item: unknown, index: number): GitHubIssueRecord {
  if (!isPlainObject(item)) {
    throw new LoredeskError("INVALID_INPUT", `GitHub issue at index ${index} must be an object`);
  }
  if (typeof item.number !== "number" || !Number.isInteger(item.number) || item.number <= 0) {
    throw new LoredeskError("INVALID_INPUT", `GitHub issue at index ${index} has invalid 'number'`);
  }
  if (typeof item.title !== "string") {
    throw new LoredeskError(
      "INVALID_INPUT",
      `GitHub issue #${item.number} is missing string 'title'`,
    );
  }
  if (typeof item.state !== "string" || item.state.trim() === "") {
    throw new LoredeskError(
      "INVALID_INPUT",
      `GitHub issue #${item.number} is missing string 'state'`,
    );
  }
  if (typeof item.html_url !== "string" || item.html_url.trim() === "") {
    throw new LoredeskError(
      "INVALID_INPUT",
      `GitHub issue #${item.number} is missing string 'html_url'`,
    );
  }
  return item as unknown as GitHubIssueRecord;
}

function extractLabelNames(labels: GitHubIssueRecord["labels"]): string[] {
  if (!Array.isArray(labels)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const label of labels) {
    const raw = typeof label === "string" ? label : label?.name;
    if (typeof raw !== "string") continue;
    const cleaned = raw.trim();
    if (cleaned !== "" && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function parseStateFilter(raw: GitHubIssueStateFilter | undefined): GitHubIssueStateFilter {
  const value = raw ?? "all";
  if (value === "open" || value === "closed" || value === "all") return value;
  throw new LoredeskError(
    "INVALID_INPUT",
    `Invalid GitHub issue state filter '${String(value)}' (expected open, closed, or all)`,
  );
}

function normalizeMaxIssues(raw: number | undefined): number {
  const value = raw ?? DEFAULT_MAX_ISSUES;
  if (!Number.isInteger(value) || value < 1) {
    throw new LoredeskError("INVALID_INPUT", "maxIssues must be a positive integer");
  }
  return value;
}

async function resolveGhCliToken(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token"], {
      timeout: 3000,
      maxBuffer: 64 * 1024,
    });
    const token = stdout.trim();
    return token !== "" ? token : undefined;
  } catch {
    return undefined;
  }
}

function parseNextLinkUrl(linkHeader: string | null, apiBaseUrl: string): string | undefined {
  if (!linkHeader) return undefined;
  const match = LINK_NEXT_RE.exec(linkHeader);
  const candidate = match?.[1]?.trim();
  if (!candidate) return undefined;
  try {
    const base = new URL(apiBaseUrl);
    const next = new URL(candidate);
    if (next.origin !== base.origin) return undefined;
    return next.toString();
  } catch {
    return undefined;
  }
}

function formatRateLimitMessage(
  status: number,
  headers: Headers,
  bodySnippet: string,
  hasToken: boolean,
): string {
  const resetRaw = headers.get("x-ratelimit-reset");
  const retryAfterRaw = headers.get("retry-after");
  let resetInfo = "";
  if (resetRaw && /^\d+$/.test(resetRaw.trim())) {
    const resetMs = Number.parseInt(resetRaw.trim(), 10) * 1000;
    if (Number.isFinite(resetMs)) {
      resetInfo = ` Resets at ${new Date(resetMs).toISOString()}.`;
    }
  } else if (retryAfterRaw && /^\d+$/.test(retryAfterRaw.trim())) {
    resetInfo = ` Retry after ${retryAfterRaw.trim()}s.`;
  }
  const authHint = hasToken
    ? " Wait until the rate-limit window resets or reduce the number of requests."
    : " Set GITHUB_TOKEN or pass --github-token for higher rate limits (5,000 req/hr).";
  const detail = bodySnippet.trim() !== "" ? ` (${bodySnippet.trim()})` : "";
  return `GitHub API rate limit exceeded (HTTP ${status})${detail}.${resetInfo}${authHint}`;
}

async function readLocalGitHubJson(
  filePath: string,
  stateFilter: GitHubIssueStateFilter,
  labelsFilter: readonly string[] | undefined,
  includePullRequests: boolean,
  maxIssues: number,
): Promise<{ repo: string; issues: GitHubIssueRecord[] }> {
  if (filePath.includes("\0")) {
    throw new LoredeskError("INVALID_INPUT", "Source path must not contain NUL bytes");
  }
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(filePath);
  } catch {
    throw new LoredeskError("NOT_FOUND", `Source path does not exist: ${filePath}`, {
      path: filePath,
    });
  }
  if (info.isSymbolicLink()) {
    throw new LoredeskError("INVALID_INPUT", `Source path must not be a symlink: ${filePath}`, {
      path: filePath,
    });
  }
  if (!info.isFile()) {
    throw new LoredeskError("INVALID_INPUT", `Source path must be a regular file: ${filePath}`, {
      path: filePath,
    });
  }
  if (info.size > MAX_SOURCE_FILE_BYTES) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `File exceeds max size (${Math.round(MAX_SOURCE_FILE_BYTES / (1024 * 1024))} MiB): ${filePath}`,
    );
  }

  const raw = await readFile(filePath);
  if (raw.byteLength > MAX_SOURCE_FILE_BYTES) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `File exceeds max size (${Math.round(MAX_SOURCE_FILE_BYTES / (1024 * 1024))} MiB): ${filePath}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid GitHub issues JSON file: ${(error as Error).message}`,
    );
  }

  if (!Array.isArray(parsed)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "GitHub issues JSON file must contain a JSON array of issue objects",
    );
  }

  const requiredLabels = (labelsFilter ?? [])
    .map((l) => l.trim().toLowerCase())
    .filter((l) => l !== "");

  const issues: GitHubIssueRecord[] = [];
  let detectedRepo: string | undefined;

  for (let i = 0; i < parsed.length; i++) {
    const rec = validateIssueRecord(parsed[i], i);
    if (!detectedRepo) {
      const m = GITHUB_HTML_URL_RE.exec(rec.html_url);
      if (m?.[1] && m[2]) detectedRepo = `${m[1]}/${m[2]}`;
    }
    if (!includePullRequests && rec.pull_request !== undefined) continue;
    if (stateFilter !== "all" && rec.state.toLowerCase() !== stateFilter) continue;
    if (requiredLabels.length > 0) {
      const issueLabels = new Set(extractLabelNames(rec.labels).map((l) => l.toLowerCase()));
      if (!requiredLabels.every((req) => issueLabels.has(req))) continue;
    }
    issues.push(rec);
    if (issues.length >= maxIssues) break;
  }

  const fallbackRepo = `local/${slugifySegment(basename(filePath, ".json") || "issues")}`;
  return { repo: detectedRepo ?? fallbackRepo, issues };
}

async function fetchWithSameOriginRedirects(
  fetchImpl: typeof globalThis.fetch,
  initialUrl: string,
  headers: Record<string, string>,
  allowedOrigin: string,
  repo: string,
  secrets: readonly string[],
): Promise<Response> {
  let url = initialUrl;
  const visited = new Set<string>([url]);
  let hops = 0;

  for (;;) {
    let res: Response;
    try {
      res = await fetchImpl(url, { headers, redirect: "manual" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new LoredeskError(
        "INVALID_INPUT",
        redactSecrets(`Failed to fetch GitHub issues for ${repo}: ${msg}`, secrets),
      );
    }

    if (res.type === "opaqueredirect" || res.status === 0) {
      throw new LoredeskError(
        "INVALID_INPUT",
        redactSecrets(`GitHub API redirect for ${repo} was rejected (opaque redirect)`, secrets),
      );
    }

    if (!REDIRECT_STATUSES.has(res.status)) {
      return res;
    }

    await res.body?.cancel().catch(() => undefined);

    const location = res.headers.get("location")?.trim();
    if (!location) {
      throw new LoredeskError(
        "INVALID_INPUT",
        redactSecrets(
          `GitHub API redirect for ${repo} (HTTP ${res.status}) is missing a Location header`,
          secrets,
        ),
      );
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, url);
    } catch {
      throw new LoredeskError(
        "INVALID_INPUT",
        redactSecrets(
          `GitHub API redirect for ${repo} has invalid Location '${location}'`,
          secrets,
        ),
      );
    }

    if (nextUrl.origin !== allowedOrigin) {
      throw new LoredeskError(
        "INVALID_INPUT",
        redactSecrets(
          `GitHub API redirect for ${repo}: refusing cross-origin redirect to ${nextUrl.origin}`,
          secrets,
        ),
      );
    }

    const resolved = nextUrl.toString();
    if (visited.has(resolved)) {
      throw new LoredeskError(
        "INVALID_INPUT",
        redactSecrets(`GitHub API redirect loop detected for ${repo}`, secrets),
      );
    }

    if (hops >= MAX_REDIRECT_HOPS) {
      throw new LoredeskError(
        "INVALID_INPUT",
        redactSecrets(
          `GitHub API exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}) for ${repo}`,
          secrets,
        ),
      );
    }

    visited.add(resolved);
    url = resolved;
    hops++;
  }
}

/**
 * Fetches GitHub issues either from a local `.json` file or via the GitHub REST API
 * with automatic pagination (`Link: rel="next"` / page increment), PR filtering,
 * rate-limit handling, and strict secret redaction on all errors.
 */
export async function fetchGitHubIssues(
  target: string,
  options: GitHubImportOptions = {},
): Promise<{ repo: string; issues: GitHubIssueRecord[] }> {
  const stateFilter = parseStateFilter(options.state);
  const maxIssues = normalizeMaxIssues(options.maxIssues);
  const includePullRequests = options.includePullRequests === true;

  const trimmedTarget = target.trim();
  if (trimmedTarget.toLowerCase().endsWith(".json") && !/^https?:\/\//i.test(trimmedTarget)) {
    return readLocalGitHubJson(
      trimmedTarget,
      stateFilter,
      options.labels,
      includePullRequests,
      maxIssues,
    );
  }

  const { owner, repo: repoName } = parseGitHubRepoRef(trimmedTarget);
  const repo = `${owner}/${repoName}`;
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const secrets: string[] = [];
  let token = options.token?.trim() || undefined;
  if (!token) {
    const envToken = process.env.GITHUB_TOKEN?.trim();
    if (envToken) token = envToken;
  }
  if (
    !token &&
    options.useGhCli !== false &&
    options.fetch === undefined &&
    options.apiBaseUrl === undefined
  ) {
    token = await resolveGhCliToken();
  }
  if (token) secrets.push(token);
  if (options.token && options.token.trim() !== "") secrets.push(options.token.trim());
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim() !== "") {
    secrets.push(process.env.GITHUB_TOKEN.trim());
  }

  let apiOrigin: string;
  try {
    apiOrigin = new URL(apiBaseUrl).origin;
  } catch {
    throw new LoredeskError(
      "INVALID_INPUT",
      redactSecrets(`Invalid GitHub API base URL '${apiBaseUrl}'`, secrets),
    );
  }

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "loredesk",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const buildPageUrl = (page: number): string => {
    const url = new URL(
      `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/issues`,
    );
    url.searchParams.set("state", stateFilter);
    url.searchParams.set("per_page", String(PAGE_SIZE));
    url.searchParams.set("page", String(page));
    url.searchParams.set("sort", "created");
    url.searchParams.set("direction", "asc");
    if (options.labels && options.labels.length > 0) {
      url.searchParams.set("labels", options.labels.join(","));
    }
    return url.toString();
  };

  const issues: GitHubIssueRecord[] = [];
  const seenIssueNumbers = new Set<number>();
  const seenUrls = new Set<string>();
  const maxPages = Math.ceil(maxIssues / PAGE_SIZE) + 50;
  let page = 1;
  let currentUrl: string | undefined = buildPageUrl(page);

  while (currentUrl !== undefined && issues.length < maxIssues && page <= maxPages) {
    if (seenUrls.has(currentUrl)) break;
    seenUrls.add(currentUrl);

    const res = await fetchWithSameOriginRedirects(
      fetchImpl,
      currentUrl,
      headers,
      apiOrigin,
      repo,
      secrets,
    );

    if (!res.ok) {
      let bodySnippet = "";
      try {
        const rawErr = await res.text();
        try {
          const parsedErr = JSON.parse(rawErr) as { message?: unknown };
          bodySnippet =
            typeof parsedErr.message === "string" ? parsedErr.message : rawErr.slice(0, 300);
        } catch {
          bodySnippet = rawErr.slice(0, 300);
        }
      } catch {
        // Ignore error body read failure.
      }
      const safeSnippet = redactSecrets(bodySnippet, secrets);

      const rateRemaining = res.headers.get("x-ratelimit-remaining");
      const retryAfter = res.headers.get("retry-after");
      const isRateLimited =
        res.status === 429 ||
        (res.status === 403 &&
          (rateRemaining === "0" ||
            retryAfter !== null ||
            res.headers.get("x-ratelimit-reset") !== null ||
            /rate limit/i.test(safeSnippet)));

      if (isRateLimited) {
        throw new LoredeskError(
          "RATE_LIMITED",
          redactSecrets(
            formatRateLimitMessage(res.status, res.headers, safeSnippet, token !== undefined),
            secrets,
          ),
        );
      }

      if (res.status === 404) {
        throw new LoredeskError(
          "NOT_FOUND",
          redactSecrets(`GitHub repository not found or inaccessible: ${repo}`, secrets),
        );
      }
      if (res.status === 401) {
        throw new LoredeskError(
          "UNAUTHORIZED",
          redactSecrets(`GitHub authentication failed for ${repo} (HTTP 401)`, secrets),
        );
      }
      throw new LoredeskError(
        "INVALID_INPUT",
        redactSecrets(
          `GitHub API request failed for ${repo} (HTTP ${res.status}): ${safeSnippet || res.statusText}`,
          secrets,
        ),
      );
    }

    let batch: unknown;
    try {
      batch = await res.json();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new LoredeskError(
        "INVALID_INPUT",
        redactSecrets(`Invalid JSON response from GitHub API for ${repo}: ${msg}`, secrets),
      );
    }

    if (!Array.isArray(batch)) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Unexpected GitHub API response for ${repo}: expected an array of issues`,
      );
    }

    if (batch.length === 0) break;

    for (let i = 0; i < batch.length; i++) {
      const rec = validateIssueRecord(batch[i], i);
      if (!includePullRequests && rec.pull_request !== undefined) continue;
      if (seenIssueNumbers.has(rec.number)) continue;
      seenIssueNumbers.add(rec.number);
      issues.push(rec);
      if (issues.length >= maxIssues) break;
    }

    if (issues.length >= maxIssues) break;

    const nextFromHeader = parseNextLinkUrl(res.headers.get("link"), apiBaseUrl);
    if (nextFromHeader) {
      currentUrl = nextFromHeader;
      page++;
    } else if (batch.length >= PAGE_SIZE) {
      page++;
      currentUrl = buildPageUrl(page);
    } else {
      currentUrl = undefined;
    }
  }

  return { repo, issues };
}

function isBoundaryBeforeHash(ch: string | undefined): boolean {
  if (ch === undefined) return true;
  // Avoid matching inside identifiers, paths, or markdown link brackets/parens.
  return !/[A-Za-z0-9_/[\]]/.test(ch);
}

function rewriteIssueCrossRefsInPlainSegment(
  segment: string,
  selfNumber: number,
  importedIssueNumbers: ReadonlySet<number>,
): string {
  if (!segment.includes("#")) return segment;

  // Mask bare URLs so `#123` fragments in URLs are never rewritten.
  const urlSpans: { start: number; end: number }[] = [];
  for (const match of segment.matchAll(BARE_URL_RE)) {
    if (match.index !== undefined) {
      urlSpans.push({ start: match.index, end: match.index + match[0].length });
    }
  }

  const replaceChunk = (chunk: string): string =>
    chunk.replace(ISSUE_REF_RE, (full, digits: string, offset: number, src: string) => {
      const prev = offset > 0 ? src[offset - 1] : undefined;
      if (!isBoundaryBeforeHash(prev)) return full;
      const num = Number.parseInt(digits, 10);
      if (!Number.isSafeInteger(num) || num === selfNumber || !importedIssueNumbers.has(num)) {
        return full;
      }
      return `[#${num}](./issue-${num}.md)`;
    });

  if (urlSpans.length === 0) return replaceChunk(segment);

  let out = "";
  let cursor = 0;
  for (const span of urlSpans) {
    if (span.start > cursor) {
      out += replaceChunk(segment.slice(cursor, span.start));
    }
    out += segment.slice(span.start, span.end);
    cursor = span.end;
  }
  if (cursor < segment.length) {
    out += replaceChunk(segment.slice(cursor));
  }
  return out;
}

function rewriteIssueCrossReferences(
  markdown: string,
  selfNumber: number,
  importedIssueNumbers: ReadonlySet<number>,
): string {
  if (!markdown.includes("#") || importedIssueNumbers.size === 0) return markdown;

  // Keep existing Markdown links `[text](url)` untouched while rewriting plain text around them.
  let sentinel = "LDLINKPH";
  while (markdown.includes(sentinel)) {
    sentinel = `${sentinel}X`;
  }
  const placeholders: string[] = [];
  const masked = rewriteMarkdownLinksLinear(markdown, (link) => {
    const token = `__${sentinel}_${placeholders.length}__`;
    placeholders.push(link.full);
    return token;
  });

  const rewritten = rewriteIssueCrossRefsInPlainSegment(masked, selfNumber, importedIssueNumbers);
  if (placeholders.length === 0) return rewritten;

  const restoreRe = new RegExp(`__${sentinel}_(\\d+)__`, "g");
  return rewritten.replace(restoreRe, (_m, idxStr: string) => {
    const idx = Number.parseInt(idxStr, 10);
    return placeholders[idx] ?? "";
  });
}

function splitRepoOwnerAndName(repo: string): { owner: string; repoName: string } {
  const parts = repo.split("/").filter((s) => s !== "");
  if (parts.length >= 2) {
    return { owner: parts[0] ?? "github", repoName: parts[1] ?? "repo" };
  }
  return { owner: "github", repoName: parts[0] ?? "repo" };
}

function computeIssueHash(issue: GitHubIssueRecord): string {
  const canonical = {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    state: issue.state,
    html_url: issue.html_url,
    labels: extractLabelNames(issue.labels),
    author: issue.user?.login ?? null,
    assignees: (issue.assignees ?? [])
      .map((a) => a.login)
      .filter((login): login is string => typeof login === "string" && login !== ""),
    milestone: issue.milestone?.title ?? null,
    created_at: issue.created_at ?? null,
    updated_at: issue.updated_at ?? null,
    closed_at: issue.closed_at ?? null,
  };
  return sha256Prefixed(JSON.stringify(canonical));
}

/**
 * Converts fetched GitHub issues into OKF `BundleFile[]` entries (tasks by default,
 * or plain concepts when `mode: "concept"`), with cross-issue `#123` linking,
 * HTML/URL sanitization, `extra.github`, and `extra.provenance` metadata.
 */
export function convertGitHubIssues(
  repo: string,
  issues: readonly GitHubIssueRecord[],
  actor: string,
  options: ConvertOptions & { mode?: GitHubImportMode } = {},
): ConverterResult {
  const mode: GitHubImportMode = options.mode ?? "task";
  const explicitDefaultType =
    options.defaultType !== undefined && options.defaultType.trim() !== ""
      ? options.defaultType.trim()
      : undefined;
  const importedAt = options.importedAt ?? new Date().toISOString();

  const { owner, repoName } = splitRepoOwnerAndName(repo);
  const ownerSlug = slugifySegment(owner);
  const repoSlug = slugifySegment(repoName);

  const sortedIssues = [...issues].sort((a, b) => a.number - b.number);
  const importedIssueNumbers = new Set<number>(sortedIssues.map((i) => i.number));

  const files: BundleFile[] = [];
  const warnings: ImportWarning[] = [];

  for (const issue of sortedIssues) {
    const conceptId = clampConceptId(
      `github/${ownerSlug}/${repoSlug}/issue-${issue.number}`,
      MAX_CONCEPT_ID_LENGTH,
    );
    const title = issue.title.trim() || `Issue #${issue.number}`;
    const tags = extractLabelNames(issue.labels);

    const rawBody = (issue.body ?? "").replace(/\r\n?/g, "\n").trim();
    const sanitizedBody =
      rawBody === ""
        ? ""
        : transformOutsideCode(rawBody, (segment) => {
            const safe = stripDangerousHtmlInMarkdown(stripUnsafeMarkdownLinks(segment));
            return rewriteIssueCrossReferences(safe, issue.number, importedIssueNumbers);
          });

    const safeUrl = classifyUrlScheme(issue.html_url) === "safe-external";
    const sourceLine = safeUrl
      ? `Source: [#${issue.number}](${issue.html_url})`
      : `Source: #${issue.number}`;
    const body = sanitizedBody === "" ? `${sourceLine}\n` : `${sourceLine}\n\n${sanitizedBody}\n`;

    const githubMeta: Record<string, unknown> = {
      repo,
      number: issue.number,
      state: issue.state,
      url: issue.html_url,
    };
    if (issue.user?.login) githubMeta.author = issue.user.login;
    const assignees = (issue.assignees ?? [])
      .map((a) => a.login)
      .filter((login): login is string => typeof login === "string" && login !== "");
    if (assignees.length > 0) githubMeta.assignees = assignees;
    if (issue.milestone?.title) githubMeta.milestone = issue.milestone.title;
    if (issue.created_at) githubMeta.created_at = issue.created_at;
    if (issue.updated_at) githubMeta.updated_at = issue.updated_at;
    if (issue.closed_at !== undefined && issue.closed_at !== null) {
      githubMeta.closed_at = issue.closed_at;
    }

    const extra: Record<string, unknown> = {
      github: githubMeta,
      provenance: buildProvenance({
        source: "github",
        sourceKey: `github:${repo.toLowerCase()}#${issue.number}`,
        sourceUrl: issue.html_url,
        importedAt,
        sourceHash: computeIssueHash(issue),
      }),
    };

    const doc: ConceptDocument & { type: string } = {
      type:
        mode === "concept"
          ? (explicitDefaultType ?? DEFAULT_CONCEPT_TYPE)
          : (explicitDefaultType ?? "Task"),
      title,
      resource: issue.html_url,
      tags,
      extra,
      body,
    };
    if (issue.created_at && issue.created_at.trim() !== "") {
      doc.timestamp = issue.created_at;
    }
    if (mode !== "concept") {
      doc.task = {
        kind: "task",
        state: issue.state.toLowerCase() === "closed" ? "done" : "open",
        created_by: actor,
        priority: 0,
        refs: [{ type: "github", url: issue.html_url, name: `${repo}#${issue.number}` }],
      };
    }

    files.push({
      path: `${conceptId}.md`,
      content: serializeConceptFile(doc),
    });
  }

  return { files, skipped: [], warnings };
}
