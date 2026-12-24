import type { AclView } from "../acl/index.js";
import type { ConceptStatus } from "../frontmatter.js";

export const DEFAULT_CONCEPT_TYPE = "Concept";
export const OKF_VERSION = "0.2";
export const OKF_REPO_URL = "https://github.com/GoogleCloudPlatform/open-knowledge-format";
export const OKF_SPEC_URL =
  "https://github.com/GoogleCloudPlatform/open-knowledge-format/blob/main/SPEC.md";

export const MAX_MCP_IMPORT_FILES = 500;
export const MAX_MCP_IMPORT_FILE_BYTES = 1 * 1024 * 1024;
export const MAX_MCP_IMPORT_TOTAL_BYTES = 10 * 1024 * 1024;

/** One file to import, with a bundle-relative POSIX path (e.g. "company/pricing.md"). */
export interface BundleFile {
  path: string;
  content: string;
}

export type ImportWarningCode =
  | "BROKEN_LINK"
  | "INVALID_FRONTMATTER"
  | "INVALID_ID"
  | "MISSING_TYPE"
  | "INVALID_NAMESPACE"
  | "SKIPPED_EXISTING"
  | "ID_COLLISION";

export interface ImportWarning {
  code: ImportWarningCode;
  /** Bundle-relative POSIX path (or concept id) where the warning occurred. */
  path: string;
  message: string;
  /** Unresolved target concept id for BROKEN_LINK warnings. */
  target?: string;
}

export type ImportExistingStrategy = "update" | "skip" | "error";
export type ImportMode = "merge" | "replace";

export interface CloneProvenanceOptions {
  source: string;
  keyPrefix: string;
  sourceUrl?: string;
  sourcePath?: string;
  importedAt?: string;
}

export interface ImportFilesOptions {
  /** Type assigned to files without frontmatter or without `type`. Default: "Concept". */
  defaultType?: string;
  /** Status assigned when `loredesk.status` is absent. Default: "published". */
  defaultStatus?: ConceptStatus;
  /** Behaviour when a concept id already exists in the desk. Default: "update". */
  onExisting?: ImportExistingStrategy;
  /** Import mode: "merge" (default) keeps unmentioned concepts; "replace" tombstones them in the same change. */
  mode?: ImportMode;
  /** Change message recorded on the import change row. */
  log?: string;
  /** Optional path prefix prepended to every imported concept id and section path. */
  prefix?: string;
  /** When true, computes the full import plan read-only without writing any DB rows. */
  dryRun?: boolean;
  /** Optional provenance metadata attached to every imported concept's `extra.provenance`. */
  provenance?: CloneProvenanceOptions;
  /** Optional ACL view; when present with write restrictions, rejects unauthorized writes with FORBIDDEN. */
  acl?: AclView | null;
  /** When true, strictly validates every input file path before processing. */
  strictPaths?: boolean;
}

export interface ImportBundleOptions extends ImportFilesOptions {
  /** Directory containing the OKF bundle or plain Markdown files. */
  dir: string;
}

export interface ImportResult {
  /** Single import change id (e.g. "c-1"), undefined when nothing changed. */
  change?: string;
  /** Concept ids imported (created + updated + unchanged). */
  concepts: string[];
  /** Number of newly created concepts. */
  created: number;
  /** Number of existing concepts updated with new revisions. */
  updated: number;
  /** Number of existing concepts whose content was already identical. */
  unchanged: number;
  /** Number of existing concepts tombstoned in `mode: "replace"` (omitted when 0). */
  deleted?: number;
  /** Number of folder section descriptions added or updated from index.md files (omitted when 0). */
  sections_updated?: number;
  /** Bundle-relative paths skipped (unconsumed index.md, log.md, non-concept or existing-skipped files). */
  skipped: string[];
  /** Non-fatal issues collected during import, including broken links. */
  warnings: ImportWarning[];
  /** True when executed with `dryRun: true` (omitted on real imports). */
  dry_run?: boolean;
  /** Sample paths/ids for create, update, and skip buckets (omitted when not dryRun). */
  samples?: { create: string[]; update: string[]; skip: string[] };
}

export interface RenderBundleOptions {
  /** Export the desk as it was at a change id (c-193), tag name, or ISO date. */
  asOf?: string;
  /** Include concepts with status "draft". Default: false. */
  includeDrafts?: boolean;
  /** Descriptions for folder sections in index.md, keyed by folder path (e.g. "references"). */
  sectionDescriptions?: Record<string, string>;
  /** Title for root index.md. Default: "Knowledge Index". */
  title?: string;
  /** Optional intro description for root index.md. */
  description?: string;
  /** Clock used for current lease-expiry checks when exporting tasks. Default: systemClock. */
  clock?: { now(): string };
  /** Optional ACL view; when present with read restrictions, hidden concepts and events are omitted. */
  acl?: AclView | null;
}

export interface RenderedBundle {
  /** Relative POSIX path → UTF-8 file content (includes index.md and log.md). */
  files: Map<string, string>;
  /** Number of concept files (excluding index.md and log.md). */
  concepts: number;
  /** Number of events written to log.md. */
  events: number;
  /** Resolved change id (e.g. "c-3") when asOf matched a change. */
  asOfChange?: string;
}

export interface ExportBundleOptions extends RenderBundleOptions {
  /** Directory to write the exported OKF bundle into (created if needed). */
  dir: string;
}

export interface ExportBundleResult {
  /** Destination directory. */
  dir: string;
  /** Number of concept files written (excluding index.md and log.md). */
  concepts: number;
  /** Relative POSIX paths of all written files (sorted, including index.md and log.md). */
  files: string[];
  /** Number of events written to log.md. */
  events: number;
  /** Resolved change id (e.g. "c-3") when asOf matched a change. */
  asOfChange?: string;
}
