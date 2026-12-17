import type { BundleFile, ImportFilesOptions, ImportResult, ImportWarning } from "../okf/types.js";

export const IMPORT_SOURCES = ["obsidian", "notion", "confluence"] as const;
export type ImportSourceFormat = (typeof IMPORT_SOURCES)[number];

export const IMPORT_FROM_FORMATS = ["okf", ...IMPORT_SOURCES] as const;
export type ImportFromFormat = (typeof IMPORT_FROM_FORMATS)[number];

/** Resource caps enforced uniformly across folder walks and zip archives. */
export const MAX_SOURCE_FILES = 20_000;
export const MAX_SOURCE_ENTRIES = MAX_SOURCE_FILES * 2;
export const MAX_SOURCE_TOTAL_BYTES = 256 * 1024 * 1024;
export const MAX_SOURCE_FILE_BYTES = 32 * 1024 * 1024;

export interface SourceLimits {
  maxFiles?: number;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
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
  /** Local folder or .zip file path. */
  path: string;
}

export interface ImportFromResult extends ImportResult {
  /** Source items skipped during reading or conversion (attachments, symlinks, unsafe paths, etc.). */
  skipped_sources: SkippedSourceItem[];
}
