import type { BundleFile, ImportFilesOptions, ImportResult, ImportWarning } from "../okf/types.js";

export const IMPORT_SOURCES = [
  "obsidian",
  "notion",
  "confluence",
  "markdown",
  "agents-md",
  "github",
] as const;
export type ImportSourceFormat = (typeof IMPORT_SOURCES)[number];

export const IMPORT_FROM_FORMATS = ["okf", ...IMPORT_SOURCES] as const;
export type ImportFromFormat = (typeof IMPORT_FROM_FORMATS)[number];

export interface ImportProvenance {
  source: ImportSourceFormat;
  source_key: string;
  source_path?: string;
  source_url?: string;
  imported_at: string;
  source_hash: string;
}

export type GitHubIssueStateFilter = "open" | "closed" | "all";
export type GitHubImportMode = "task" | "concept";

export interface GitHubIssueLabel {
  name?: string;
}

export interface GitHubIssueUser {
  login?: string;
}

export interface GitHubIssueMilestone {
  title?: string;
}

export interface GitHubIssueRecord {
  number: number;
  title: string;
  body?: string | null;
  state: string;
  html_url: string;
  labels?: readonly (string | GitHubIssueLabel)[];
  user?: GitHubIssueUser | null;
  assignees?: readonly GitHubIssueUser[] | null;
  milestone?: GitHubIssueMilestone | null;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  pull_request?: unknown;
}

export interface GitHubImportOptions {
  /** Issue state filter. Default: "all". */
  state?: GitHubIssueStateFilter;
  /** Target representation: "task" (default) or "concept". */
  mode?: GitHubImportMode;
  /** Optional GitHub label filter(s). */
  labels?: string[];
  /** Optional GitHub personal access token. */
  token?: string;
  /** Optional custom fetch implementation (for testing). */
  fetch?: typeof globalThis.fetch;
  /** Optional GitHub REST API base URL. Default: "https://api.github.com". */
  apiBaseUrl?: string;
  /** Allow falling back to `gh auth token` when no token is provided. Default: true. */
  useGhCli?: boolean;
  /** Maximum number of issues to fetch across pages. Default: 2000. */
  maxIssues?: number;
  /** Include pull requests returned by the issues API. Default: false. */
  includePullRequests?: boolean;
}

/** Resource caps enforced uniformly across folder walks and zip archives. */
export const MAX_SOURCE_FILES = 20_000;
export const MAX_SOURCE_ENTRIES = MAX_SOURCE_FILES * 2;
export const MAX_SOURCE_TOTAL_BYTES = 256 * 1024 * 1024;
export const MAX_SOURCE_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_SOURCE_DEPTH = 32;

export interface SourceLimits {
  maxFiles?: number;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
  maxDepth?: number;
  /** Strip a single common top-level wrapper directory when reading `.zip` archives. */
  stripSingleRootDir?: boolean;
}

export interface SourceFile {
  /** POSIX-normalized relative path inside the source folder or archive. */
  path: string;
  bytes: Uint8Array;
}

export interface SkippedSourceItem {
  path: string;
  reason: string;
}

export interface ReadSourceResult {
  files: SourceFile[];
  skipped: SkippedSourceItem[];
  /** Human-readable label for default change log messages (e.g. vault/folder/zip name). */
  label: string;
}

export interface ConvertOptions {
  /** Concept type assigned when the source does not specify one. Default: "Concept". */
  defaultType?: string;
  /** Optional ISO timestamp for `provenance.imported_at` (defaults to current UTC time). */
  importedAt?: string;
  /** Optional CSV resource caps (column, row, and total cell limits) for Notion CSV imports. */
  csvLimits?: {
    maxColumns?: number;
    maxRows?: number;
    maxCells?: number;
  };
}

export interface ConverterResult {
  files: BundleFile[];
  skipped: SkippedSourceItem[];
  warnings: ImportWarning[];
}

export interface ImportFromOptions extends ImportFilesOptions {
  /** External source format to convert before importing. */
  source: ImportSourceFormat;
  /** Local folder, file, `.zip` archive, or GitHub repo ref / JSON path. */
  path: string;
  /** Optional ISO timestamp for `provenance.imported_at` (deterministic tests). */
  importedAt?: string;
  /** Options specific to `--from github`. */
  github?: GitHubImportOptions;
}

export interface ImportFromResult extends ImportResult {
  /** Source items skipped during reading or conversion (attachments, symlinks, unsafe paths, etc.). */
  skipped_sources: SkippedSourceItem[];
}
