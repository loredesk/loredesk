import type { AclView } from "../acl/index.js";
import type { ConceptStatus } from "../frontmatter.js";
import type { ProjectFields, ProjectState, TaskFields, TaskState } from "../tasks/types.js";

/** Content of one concept revision: OKF fields, Loredesk status and the body. */
export interface ConceptState {
  type: string;
  title?: string;
  description?: string;
  resource?: string;
  tags: string[];
  timestamp?: string;
  extra: Record<string, unknown>;
  status: ConceptStatus;
  body: string;
  /** Structured side of type: Project. */
  project?: ProjectState;
  /** Structured side of type: Task. */
  task?: TaskState;
}

/** README `read` output. */
export interface Concept {
  id: string;
  type: string;
  title?: string;
  description?: string;
  resource?: string;
  tags: string[];
  timestamp?: string;
  extra: Record<string, unknown>;
  body: string;
  status: ConceptStatus;
  author?: string;
  version: number;
  updated_at: string;
  links: string[];
  backlinks?: string[];
  task?: TaskFields;
  project?: ProjectFields;
}

/** README `write` input. */
export interface WriteInput {
  id: string;
  type: string;
  body: string;
  title?: string;
  description?: string;
  resource?: string;
  tags?: string[];
  extra?: Record<string, unknown>;
  status?: ConceptStatus;
  /** Omit to create; required to update. */
  expected_version?: number;
  /** One-line change note for log.md. */
  log?: string;
}

/** README `write` output, plus the change id the write created (or reused on a no-op). */
export interface WriteResult {
  id: string;
  version: number;
  status: ConceptStatus;
  broken_links: string[];
  change: string;
}

export interface ReadInput {
  ids: string[];
  with_backlinks?: boolean;
  /** Change id (c-193), tag name or ISO date. */
  as_of?: string;
}

export interface ReadResult {
  concepts: Concept[];
  missing: string[];
}

export interface WriteBatchOptions {
  /** "import" for bundle imports; default "write". */
  kind?: "write" | "import";
  log?: string;
  /** Optional path-prefix ACL view for token-authenticated callers (D1). */
  acl?: AclView | null;
}

export interface WriteBatchResult {
  /** The change created, undefined when nothing changed. */
  change?: string;
  results: WriteResult[];
}

export interface DeleteInput {
  id: string;
  /** When given, must match the current version. */
  expected_version?: number;
  log?: string;
}

export interface DeleteResult {
  id: string;
  /** Version of the tombstone revision. */
  version: number;
  change: string;
}

export interface HistoryEntry {
  version: number;
  change: string;
  at: string;
  actor?: string;
  kind: string;
  message?: string;
  deleted: boolean;
  status?: ConceptStatus;
  title?: string;
  additions?: number;
  deletions?: number;
  verified_by?: string;
}

export interface FieldChange {
  /** OKF field, "status", or "extra.<key>" for unknown frontmatter. */
  field: string;
  from?: unknown;
  to?: unknown;
}

export interface DiffResult {
  id: string;
  from: number;
  to: number;
  /** Frontmatter changes, in field order. */
  frontmatter: FieldChange[];
  /** Unified diff of the body (empty string when the body is unchanged). */
  patch: string;
}

export interface RevertResult {
  /** The revert change, undefined when every target already had the wanted state. */
  change?: string;
  /** Concepts written by the revert. */
  reverted: { id: string; version: number; deleted: boolean }[];
  /** Concepts that had later changes, which the revert overwrote (still in history). */
  overwritten: string[];
}

export interface TagResult {
  name: string;
  change: string;
}
