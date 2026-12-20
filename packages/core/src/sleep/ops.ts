import { posix } from "node:path";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import {
  type AclView,
  canReadSectionPath,
  canWriteSectionPath,
  effectiveLiveConceptAccess,
  hasWriteRestrictions,
} from "../acl/index.js";
import { contentAuthorOf, normalizeSectionPath } from "../concepts/change-service.js";
import type { ConceptStatus } from "../frontmatter.js";
import { isValidConceptId } from "../ids.js";
import { resolveLinkTarget, WIKI_LINK_RE } from "../links.js";
import {
  type DecodedScratchRef,
  decodeScratchRef,
  getAgentScratchEntryForSleep,
  hashScratchValue,
  scratchNoteKey,
} from "../scratch/scratch-service.js";
import type { Storage } from "../storage/types.js";
import { loadLiveScratchPromotions } from "./packet.js";
import type { SleepProtectMode } from "./sleep-service.js";

export interface SleepRewriteOp {
  op: "rewrite";
  id: string;
  expected_version: number;
  body?: string;
  title?: string;
  description?: string;
  tags?: string[];
  status?: ConceptStatus;
  why: string;
}

export interface SleepMergeOp {
  op: "merge";
  from: string;
  into: string;
  body: string;
  why: string;
}

export interface SleepLinkOp {
  op: "link";
  src: string;
  dst: string;
  weight: number;
  kind?: string;
  why?: string;
}

export interface SleepSalienceOp {
  op: "salience";
  id: string;
  value: number;
  why?: string;
}

export interface SleepArchiveOp {
  op: "archive";
  id: string;
  why: string;
}

export interface SleepRetagOp {
  op: "retag";
  id: string;
  tags: string[];
  why?: string;
}

export interface SleepDescribeSectionOp {
  op: "describe_section";
  path: string;
  description: string;
  why?: string;
}

export interface SleepPromoteOp {
  op: "promote";
  scratch_ref: string;
  id: string;
  title?: string;
  type?: string;
  description?: string;
  tags?: string[];
  body?: string;
  why: string;
}

export const SLEEP_PROPOSAL_KINDS = ["dedupe", "contradiction", "stale"] as const;

export type SleepProposalKind = (typeof SLEEP_PROPOSAL_KINDS)[number];

export interface SleepProposeOp {
  op: "propose";
  id: string;
  proposal_kind: SleepProposalKind;
  targets: string[];
  title: string;
  body: string;
  proposed_body?: string;
  proposed_tags?: string[];
  merge_from?: string;
  merge_into?: string;
  why: string;
}

export type SleepOp =
  | SleepRewriteOp
  | SleepMergeOp
  | SleepLinkOp
  | SleepSalienceOp
  | SleepArchiveOp
  | SleepRetagOp
  | SleepDescribeSectionOp
  | SleepPromoteOp
  | SleepProposeOp;

export const SLEEP_OP_REJECTION_CODES = [
  "OP_LIMIT",
  "DRAFT_PROTECTED",
  "HUMAN_PROTECTED",
  "SCRATCH_NOT_ENABLED",
  "NOT_FOUND",
  "FORBIDDEN",
  "INVALID_INPUT",
  "VERSION_CONFLICT",
] as const;

export type SleepOpRejectionCode = (typeof SLEEP_OP_REJECTION_CODES)[number];

export interface SleepRejectedOp {
  index: number;
  code: SleepOpRejectionCode;
  message: string;
}

export interface SleepConflict {
  op_index: number;
  id: string;
}

/** Decoded scratch source metadata persisted alongside a staged `promote` op. */
export type StagedPromoteMeta = DecodedScratchRef;

/** Staged op persisted in `sleeps.ops` with staging-time target versions and human-draft flag. */
export interface StagedSleepOp {
  op: SleepOp;
  expected_versions: Record<string, number>;
  drafted: boolean;
  promote?: StagedPromoteMeta;
}

export interface StageValidationOptions {
  /** Whether the running sleep has `reads_scratch = 1` (default false). */
  readsScratch?: boolean;
  /** Current ISO 8601 UTC timestamp for scratch expiry validation. */
  now?: string;
  /** Concept ids already targeted by staged `promote` ops in this sleep cycle. */
  stagedPromoteIds?: ReadonlySet<string>;
  /** Concept ids already targeted by staged `propose` ops in this sleep cycle. */
  stagedProposeIds?: ReadonlySet<string>;
  /** Canonical scratch note keys already targeted by staged `promote` ops in this sleep cycle. */
  stagedPromoteNotes?: ReadonlySet<string>;
  /**
   * Canonical scratch note keys with an existing live promotion from any prior sleep.
   * Loaded lazily from `tx` when omitted.
   */
  livePromotedNotes?: ReadonlySet<string>;
  /** Optional path-prefix ACL view for token-authenticated sleeper calls (D1, D5). */
  acl?: AclView | null;
}

interface ConceptMetaRow {
  id: string;
  status: ConceptStatus;
  author: string | null;
  version: number;
}

export type StageValidationResult =
  { ok: true; staged: StagedSleepOp } | { ok: false; code: SleepOpRejectionCode; message: string };

function isHumanAuthor(author: string | null): boolean {
  return author?.startsWith("human:") ?? false;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isUnitInterval(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

async function loadConceptMeta(tx: Storage, id: string): Promise<ConceptMetaRow | undefined> {
  return tx.get<ConceptMetaRow>("SELECT id, status, author, version FROM concepts WHERE id = ?", [
    id,
  ]);
}

/**
 * Validates one sleep op at staging time against live DB state, draft protection, and
 * human-edit protection. Never throws on domain/validation failures — returns a per-op
 * rejection code instead.
 */
export async function validateSleepOpForStaging(
  tx: Storage,
  op: SleepOp,
  protect: SleepProtectMode,
  options: StageValidationOptions = {},
): Promise<StageValidationResult> {
  if (!op || typeof op !== "object" || typeof op.op !== "string") {
    return { ok: false, code: "INVALID_INPUT", message: "Operation must be an object with 'op'" };
  }
  const acl = hasWriteRestrictions(options.acl) ? options.acl : null;

  switch (op.op) {
    case "rewrite": {
      if (!isValidConceptId(op.id)) {
        return { ok: false, code: "INVALID_INPUT", message: `Invalid concept id '${op.id}'` };
      }
      if (
        typeof op.expected_version !== "number" ||
        !Number.isInteger(op.expected_version) ||
        op.expected_version < 1
      ) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "rewrite requires a positive integer expected_version",
        };
      }
      if (!isNonEmptyString(op.why)) {
        return { ok: false, code: "INVALID_INPUT", message: "rewrite requires a non-empty 'why'" };
      }
      if (
        op.body === undefined &&
        op.title === undefined &&
        op.description === undefined &&
        op.tags === undefined
      ) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "rewrite must specify at least one of body, title, description, or tags",
        };
      }
      if (op.tags !== undefined && !isStringArray(op.tags)) {
        return { ok: false, code: "INVALID_INPUT", message: "rewrite tags must be strings" };
      }

      if (acl !== null) {
        const access = await effectiveLiveConceptAccess(tx, acl, op.id);
        if (access === "none") {
          return { ok: false, code: "NOT_FOUND", message: `Concept '${op.id}' does not exist` };
        }
        if (access === "read") {
          return { ok: false, code: "FORBIDDEN", message: `Write access denied for '${op.id}'` };
        }
      }

      const row = await loadConceptMeta(tx, op.id);
      if (!row) {
        return { ok: false, code: "NOT_FOUND", message: `Concept '${op.id}' does not exist` };
      }
      if (row.status === "draft") {
        return {
          ok: false,
          code: "DRAFT_PROTECTED",
          message: `Cannot rewrite draft concept '${op.id}' during sleep`,
        };
      }
      if (row.version !== op.expected_version) {
        return {
          ok: false,
          code: "VERSION_CONFLICT",
          message: `${op.id} is at version ${row.version}, not ${op.expected_version}`,
        };
      }
      if (op.status !== undefined) {
        if (op.status === "published" && row.status !== "published") {
          return {
            ok: false,
            code: "INVALID_INPUT",
            message: "Sleep ops cannot publish concepts",
          };
        }
        if (op.status === "archived") {
          return {
            ok: false,
            code: "INVALID_INPUT",
            message: "Use the 'archive' op to archive a concept",
          };
        }
      }
      if (row.status === "archived") {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `Cannot rewrite archived concept '${op.id}'`,
        };
      }

      const drafted = protect === "human" && isHumanAuthor(await contentAuthorOf(tx, op.id));
      const cleanOp: SleepRewriteOp = {
        op: "rewrite",
        id: op.id,
        expected_version: op.expected_version,
        why: op.why.trim(),
      };
      if (op.body !== undefined) cleanOp.body = op.body;
      if (op.title !== undefined) cleanOp.title = op.title;
      if (op.description !== undefined) cleanOp.description = op.description;
      if (op.tags !== undefined) cleanOp.tags = [...op.tags];

      return {
        ok: true,
        staged: {
          op: cleanOp,
          expected_versions: { [op.id]: row.version },
          drafted,
        },
      };
    }

    case "merge": {
      if (!isValidConceptId(op.from)) {
        return { ok: false, code: "INVALID_INPUT", message: `Invalid 'from' id '${op.from}'` };
      }
      if (!isValidConceptId(op.into)) {
        return { ok: false, code: "INVALID_INPUT", message: `Invalid 'into' id '${op.into}'` };
      }
      if (op.from === op.into) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `Cannot merge '${op.from}' into itself`,
        };
      }
      if (typeof op.body !== "string") {
        return { ok: false, code: "INVALID_INPUT", message: "merge requires a string 'body'" };
      }
      if (!isNonEmptyString(op.why)) {
        return { ok: false, code: "INVALID_INPUT", message: "merge requires a non-empty 'why'" };
      }

      if (acl !== null) {
        const fromAccess = await effectiveLiveConceptAccess(tx, acl, op.from);
        const intoAccess = await effectiveLiveConceptAccess(tx, acl, op.into);
        if (fromAccess === "none") {
          return { ok: false, code: "NOT_FOUND", message: `Concept '${op.from}' does not exist` };
        }
        if (intoAccess === "none") {
          return { ok: false, code: "NOT_FOUND", message: `Concept '${op.into}' does not exist` };
        }
        if (fromAccess === "read") {
          return { ok: false, code: "FORBIDDEN", message: `Write access denied for '${op.from}'` };
        }
        if (intoAccess === "read") {
          return { ok: false, code: "FORBIDDEN", message: `Write access denied for '${op.into}'` };
        }
      }

      const fromRow = await loadConceptMeta(tx, op.from);
      if (!fromRow) {
        return { ok: false, code: "NOT_FOUND", message: `Concept '${op.from}' does not exist` };
      }
      const intoRow = await loadConceptMeta(tx, op.into);
      if (!intoRow) {
        return { ok: false, code: "NOT_FOUND", message: `Concept '${op.into}' does not exist` };
      }
      if (fromRow.status === "draft") {
        return {
          ok: false,
          code: "DRAFT_PROTECTED",
          message: `Cannot merge draft concept '${op.from}'`,
        };
      }
      if (intoRow.status === "draft") {
        return {
          ok: false,
          code: "DRAFT_PROTECTED",
          message: `Cannot merge into draft concept '${op.into}'`,
        };
      }
      if (fromRow.status === "archived") {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `Source concept '${op.from}' is already archived`,
        };
      }
      if (intoRow.status === "archived") {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `Target concept '${op.into}' is archived`,
        };
      }
      if (protect === "human" && isHumanAuthor(await contentAuthorOf(tx, op.from))) {
        return {
          ok: false,
          code: "HUMAN_PROTECTED",
          message: `Cannot merge from human-authored concept '${op.from}'`,
        };
      }

      const drafted = protect === "human" && isHumanAuthor(await contentAuthorOf(tx, op.into));
      return {
        ok: true,
        staged: {
          op: {
            op: "merge",
            from: op.from,
            into: op.into,
            body: op.body,
            why: op.why.trim(),
          },
          expected_versions: { [op.from]: fromRow.version, [op.into]: intoRow.version },
          drafted,
        },
      };
    }

    case "link": {
      if (!isValidConceptId(op.src)) {
        return { ok: false, code: "INVALID_INPUT", message: `Invalid 'src' id '${op.src}'` };
      }
      if (!isValidConceptId(op.dst)) {
        return { ok: false, code: "INVALID_INPUT", message: `Invalid 'dst' id '${op.dst}'` };
      }
      if (!isUnitInterval(op.weight)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "link weight must be a number between 0 and 1",
        };
      }
      if (op.kind !== undefined && !isNonEmptyString(op.kind)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "link kind must be a non-empty string when provided",
        };
      }

      if (acl !== null) {
        const srcAccess = await effectiveLiveConceptAccess(tx, acl, op.src);
        const dstAccess = await effectiveLiveConceptAccess(tx, acl, op.dst);
        if (srcAccess === "none") {
          return { ok: false, code: "NOT_FOUND", message: `Concept '${op.src}' does not exist` };
        }
        if (dstAccess === "none") {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: `Link from '${op.src}' to '${op.dst}' does not exist`,
          };
        }
        if (srcAccess === "read") {
          return { ok: false, code: "FORBIDDEN", message: `Write access denied for '${op.src}'` };
        }
      }

      const srcRow = await loadConceptMeta(tx, op.src);
      if (!srcRow) {
        return { ok: false, code: "NOT_FOUND", message: `Concept '${op.src}' does not exist` };
      }
      const linkRow = await tx.get<{ src: string }>(
        "SELECT src FROM links WHERE src = ? AND dst = ? LIMIT 1",
        [op.src, op.dst],
      );
      if (!linkRow) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: `Link from '${op.src}' to '${op.dst}' does not exist`,
        };
      }
      if (srcRow.status === "draft") {
        return {
          ok: false,
          code: "DRAFT_PROTECTED",
          message: `Cannot modify links from draft concept '${op.src}' during sleep`,
        };
      }
      const dstRow = await loadConceptMeta(tx, op.dst);
      if (dstRow?.status === "draft") {
        return {
          ok: false,
          code: "DRAFT_PROTECTED",
          message: `Cannot modify links targeting draft concept '${op.dst}' during sleep`,
        };
      }

      const cleanOp: SleepLinkOp = {
        op: "link",
        src: op.src,
        dst: op.dst,
        weight: op.weight,
      };
      if (op.kind !== undefined) cleanOp.kind = op.kind.trim();
      if (op.why !== undefined && op.why.trim() !== "") cleanOp.why = op.why.trim();

      return {
        ok: true,
        staged: {
          op: cleanOp,
          expected_versions: { [op.src]: srcRow.version },
          drafted: false,
        },
      };
    }

    case "salience": {
      if (!isValidConceptId(op.id)) {
        return { ok: false, code: "INVALID_INPUT", message: `Invalid concept id '${op.id}'` };
      }
      if (!isUnitInterval(op.value)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "salience value must be a number between 0 and 1",
        };
      }

      if (acl !== null) {
        const access = await effectiveLiveConceptAccess(tx, acl, op.id);
        if (access === "none") {
          return { ok: false, code: "NOT_FOUND", message: `Concept '${op.id}' does not exist` };
        }
        if (access === "read") {
          return { ok: false, code: "FORBIDDEN", message: `Write access denied for '${op.id}'` };
        }
      }

      const row = await loadConceptMeta(tx, op.id);
      if (!row) {
        return { ok: false, code: "NOT_FOUND", message: `Concept '${op.id}' does not exist` };
      }
      if (row.status === "draft") {
        return {
          ok: false,
          code: "DRAFT_PROTECTED",
          message: `Cannot change salience of draft concept '${op.id}' during sleep`,
        };
      }

      const cleanOp: SleepSalienceOp = {
        op: "salience",
        id: op.id,
        value: op.value,
      };
      if (op.why !== undefined && op.why.trim() !== "") cleanOp.why = op.why.trim();

      return {
        ok: true,
        staged: {
          op: cleanOp,
          expected_versions: { [op.id]: row.version },
          drafted: false,
        },
      };
    }

    case "archive": {
      if (!isValidConceptId(op.id)) {
        return { ok: false, code: "INVALID_INPUT", message: `Invalid concept id '${op.id}'` };
      }
      if (!isNonEmptyString(op.why)) {
        return { ok: false, code: "INVALID_INPUT", message: "archive requires a non-empty 'why'" };
      }

      if (acl !== null) {
        const access = await effectiveLiveConceptAccess(tx, acl, op.id);
        if (access === "none") {
          return { ok: false, code: "NOT_FOUND", message: `Concept '${op.id}' does not exist` };
        }
        if (access === "read") {
          return { ok: false, code: "FORBIDDEN", message: `Write access denied for '${op.id}'` };
        }
      }

      const row = await loadConceptMeta(tx, op.id);
      if (!row) {
        return { ok: false, code: "NOT_FOUND", message: `Concept '${op.id}' does not exist` };
      }
      if (row.status === "draft") {
        return {
          ok: false,
          code: "DRAFT_PROTECTED",
          message: `Cannot archive draft concept '${op.id}'`,
        };
      }
      if (protect === "human" && isHumanAuthor(await contentAuthorOf(tx, op.id))) {
        return {
          ok: false,
          code: "HUMAN_PROTECTED",
          message: `Cannot archive human-authored concept '${op.id}'`,
        };
      }
      if (row.status === "archived") {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `Concept '${op.id}' is already archived`,
        };
      }

      return {
        ok: true,
        staged: {
          op: {
            op: "archive",
            id: op.id,
            why: op.why.trim(),
          },
          expected_versions: { [op.id]: row.version },
          drafted: false,
        },
      };
    }

    case "retag": {
      if (!isValidConceptId(op.id)) {
        return { ok: false, code: "INVALID_INPUT", message: `Invalid concept id '${op.id}'` };
      }
      if (!isStringArray(op.tags)) {
        return { ok: false, code: "INVALID_INPUT", message: "retag requires an array of strings" };
      }

      if (acl !== null) {
        const access = await effectiveLiveConceptAccess(tx, acl, op.id);
        if (access === "none") {
          return { ok: false, code: "NOT_FOUND", message: `Concept '${op.id}' does not exist` };
        }
        if (access === "read") {
          return { ok: false, code: "FORBIDDEN", message: `Write access denied for '${op.id}'` };
        }
      }

      const row = await loadConceptMeta(tx, op.id);
      if (!row) {
        return { ok: false, code: "NOT_FOUND", message: `Concept '${op.id}' does not exist` };
      }
      if (row.status === "draft") {
        return {
          ok: false,
          code: "DRAFT_PROTECTED",
          message: `Cannot retag draft concept '${op.id}' during sleep`,
        };
      }
      if (row.status === "archived") {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `Cannot retag archived concept '${op.id}'`,
        };
      }

      const drafted = protect === "human" && isHumanAuthor(await contentAuthorOf(tx, op.id));
      const cleanOp: SleepRetagOp = {
        op: "retag",
        id: op.id,
        tags: [...op.tags],
      };
      if (op.why !== undefined && op.why.trim() !== "") cleanOp.why = op.why.trim();

      return {
        ok: true,
        staged: {
          op: cleanOp,
          expected_versions: { [op.id]: row.version },
          drafted,
        },
      };
    }

    case "describe_section": {
      if (typeof op.path !== "string" || typeof op.description !== "string") {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "describe_section requires string 'path' and 'description'",
        };
      }
      let normalized: string;
      try {
        normalized = normalizeSectionPath(op.path);
      } catch (error) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: error instanceof Error ? error.message : `Invalid section path '${op.path}'`,
        };
      }

      if (acl !== null) {
        if (!canReadSectionPath(acl, normalized)) {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: `Section '${normalized}' does not exist`,
          };
        }
        if (!canWriteSectionPath(acl, normalized)) {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: `Write access denied for section '${normalized}'`,
          };
        }
      }

      const cleanOp: SleepDescribeSectionOp = {
        op: "describe_section",
        path: normalized,
        description: op.description,
      };
      if (op.why !== undefined && op.why.trim() !== "") cleanOp.why = op.why.trim();

      return {
        ok: true,
        staged: {
          op: cleanOp,
          expected_versions: {},
          drafted: false,
        },
      };
    }

    case "promote": {
      if (options.readsScratch !== true) {
        return {
          ok: false,
          code: "SCRATCH_NOT_ENABLED",
          message: "Scratchpad promotion is disabled for this sleep (enable --sleep-reads-scratch)",
        };
      }
      if (!isNonEmptyString(op.scratch_ref)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "promote requires a non-empty 'scratch_ref'",
        };
      }
      const decoded = decodeScratchRef(op.scratch_ref);
      if (!decoded) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "Invalid scratch_ref",
        };
      }
      if (!isValidConceptId(op.id)) {
        return { ok: false, code: "INVALID_INPUT", message: `Invalid concept id '${op.id}'` };
      }
      if (!isNonEmptyString(op.why)) {
        return { ok: false, code: "INVALID_INPUT", message: "promote requires a non-empty 'why'" };
      }
      if (op.type !== undefined && !isNonEmptyString(op.type)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "promote 'type' must be a non-empty string when provided",
        };
      }
      if (op.title !== undefined && typeof op.title !== "string") {
        return { ok: false, code: "INVALID_INPUT", message: "promote 'title' must be a string" };
      }
      if (op.description !== undefined && typeof op.description !== "string") {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "promote 'description' must be a string",
        };
      }
      if (op.tags !== undefined && !isStringArray(op.tags)) {
        return { ok: false, code: "INVALID_INPUT", message: "promote 'tags' must be strings" };
      }
      if (op.body !== undefined && typeof op.body !== "string") {
        return { ok: false, code: "INVALID_INPUT", message: "promote 'body' must be a string" };
      }

      if (acl !== null) {
        const targetAccess = acl.accessFor(op.id);
        if (targetAccess === "none") {
          return { ok: false, code: "NOT_FOUND", message: `Concept '${op.id}' does not exist` };
        }
        if (targetAccess === "read") {
          return { ok: false, code: "FORBIDDEN", message: `Write access denied for '${op.id}'` };
        }
        if (decoded.scope === "task" && decoded.task_id !== "") {
          const taskAccess = await effectiveLiveConceptAccess(tx, acl, decoded.task_id);
          if (taskAccess === "none") {
            return {
              ok: false,
              code: "NOT_FOUND",
              message: `Scratch entry '${decoded.actor}/${decoded.key}' does not exist or has expired`,
            };
          }
        }
      }

      // Never allow promote to overwrite or target any existing live concept (draft, published, or archived).
      const existing = await loadConceptMeta(tx, op.id);
      if (existing) {
        return {
          ok: false,
          code: "VERSION_CONFLICT",
          message: `Concept '${op.id}' already exists; promote can only create new draft concepts`,
        };
      }
      if (options.stagedPromoteIds?.has(op.id)) {
        return {
          ok: false,
          code: "VERSION_CONFLICT",
          message: `Concept '${op.id}' is already targeted by another staged promote op in this sleep`,
        };
      }
      const noteKey = scratchNoteKey(decoded);
      if (options.stagedPromoteNotes?.has(noteKey)) {
        return {
          ok: false,
          code: "VERSION_CONFLICT",
          message: `Scratch entry '${decoded.actor}/${decoded.key}' is already targeted by another staged promote op in this sleep`,
        };
      }

      const now = options.now ?? new Date(0).toISOString();
      const scratchEntry = await getAgentScratchEntryForSleep(tx, decoded, now);
      if (!scratchEntry) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: `Scratch entry '${decoded.actor}/${decoded.key}' does not exist or has expired`,
        };
      }
      if (hashScratchValue(scratchEntry.value) !== decoded.value_hash) {
        return {
          ok: false,
          code: "VERSION_CONFLICT",
          message: `Scratch entry '${decoded.actor}/${decoded.key}' changed since sleep_begin`,
        };
      }

      const livePromotedNotes = options.livePromotedNotes ?? (await loadLiveScratchPromotions(tx));
      if (livePromotedNotes.has(noteKey)) {
        return {
          ok: false,
          code: "VERSION_CONFLICT",
          message: `Scratch entry '${decoded.actor}/${decoded.key}' already has a live promoted concept`,
        };
      }

      const cleanOp: SleepPromoteOp = {
        op: "promote",
        scratch_ref: op.scratch_ref,
        id: op.id,
        why: op.why.trim(),
      };
      if (op.title !== undefined) cleanOp.title = op.title;
      if (op.type !== undefined) cleanOp.type = op.type.trim();
      if (op.description !== undefined) cleanOp.description = op.description;
      if (op.tags !== undefined) cleanOp.tags = [...op.tags];
      if (op.body !== undefined) cleanOp.body = op.body;

      return {
        ok: true,
        staged: {
          op: cleanOp,
          expected_versions: {},
          drafted: false,
          promote: decoded,
        },
      };
    }

    case "propose": {
      if (!isValidConceptId(op.id) || !op.id.startsWith("sleep/proposals/")) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `Proposal id '${String(op.id)}' must be a valid concept id starting with 'sleep/proposals/'`,
        };
      }
      if (
        typeof op.proposal_kind !== "string" ||
        !(SLEEP_PROPOSAL_KINDS as readonly string[]).includes(op.proposal_kind)
      ) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `Invalid proposal_kind '${String(op.proposal_kind)}' (expected ${SLEEP_PROPOSAL_KINDS.join(", ")})`,
        };
      }
      if (!isNonEmptyString(op.title)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "propose requires a non-empty 'title'",
        };
      }
      if (!isNonEmptyString(op.body)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "propose requires a non-empty 'body'",
        };
      }
      if (!isNonEmptyString(op.why)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "propose requires a non-empty 'why'",
        };
      }
      if (!Array.isArray(op.targets) || op.targets.length === 0) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "propose requires a non-empty 'targets' array",
        };
      }
      const uniqueTargets = new Set<string>();
      for (const target of op.targets) {
        if (typeof target !== "string" || !isValidConceptId(target)) {
          return {
            ok: false,
            code: "INVALID_INPUT",
            message: `Invalid target concept id '${String(target)}'`,
          };
        }
        if (uniqueTargets.has(target)) {
          return {
            ok: false,
            code: "INVALID_INPUT",
            message: `Duplicate target concept id '${target}' in propose op`,
          };
        }
        uniqueTargets.add(target);
      }
      const minTargets = op.proposal_kind === "stale" ? 1 : 2;
      if (op.targets.length < minTargets) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `propose with kind '${op.proposal_kind}' requires at least ${minTargets} distinct target(s)`,
        };
      }
      if (op.proposed_body !== undefined && typeof op.proposed_body !== "string") {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "propose 'proposed_body' must be a string",
        };
      }
      if (op.proposed_tags !== undefined && !isStringArray(op.proposed_tags)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "propose 'proposed_tags' must be strings",
        };
      }
      if (op.merge_from !== undefined) {
        if (!isNonEmptyString(op.merge_from) || !uniqueTargets.has(op.merge_from)) {
          return {
            ok: false,
            code: "INVALID_INPUT",
            message: "propose 'merge_from' must be a non-empty target id present in 'targets'",
          };
        }
      }
      if (op.merge_into !== undefined) {
        if (!isNonEmptyString(op.merge_into) || !uniqueTargets.has(op.merge_into)) {
          return {
            ok: false,
            code: "INVALID_INPUT",
            message: "propose 'merge_into' must be a non-empty target id present in 'targets'",
          };
        }
      }
      if (
        op.merge_from !== undefined &&
        op.merge_into !== undefined &&
        op.merge_from === op.merge_into
      ) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "propose 'merge_from' and 'merge_into' must be distinct",
        };
      }

      if (acl !== null) {
        const proposalAccess = acl.accessFor(op.id);
        if (!canReadSectionPath(acl, op.id) || proposalAccess === "none") {
          return { ok: false, code: "NOT_FOUND", message: `Concept '${op.id}' does not exist` };
        }
        if (!canWriteSectionPath(acl, op.id) || proposalAccess === "read") {
          return { ok: false, code: "FORBIDDEN", message: `Write access denied for '${op.id}'` };
        }
        for (const target of op.targets) {
          if (
            !canReadSectionPath(acl, target) ||
            (await effectiveLiveConceptAccess(tx, acl, target)) === "none"
          ) {
            return {
              ok: false,
              code: "NOT_FOUND",
              message: `Target concept '${target}' does not exist`,
            };
          }
        }
      }

      for (const target of op.targets) {
        const targetRow = await loadConceptMeta(tx, target);
        if (!targetRow || targetRow.status === "archived") {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: `Target concept '${target}' does not exist or is archived`,
          };
        }
      }

      const existingProposal = await loadConceptMeta(tx, op.id);
      if (existingProposal) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `Proposal concept '${op.id}' already exists`,
        };
      }
      if (options.stagedProposeIds?.has(op.id)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `Proposal concept '${op.id}' is already staged in this sleep`,
        };
      }

      const cleanOp: SleepProposeOp = {
        op: "propose",
        id: op.id,
        proposal_kind: op.proposal_kind,
        targets: [...op.targets],
        title: op.title.trim(),
        body: op.body,
        why: op.why.trim(),
      };
      if (op.proposed_body !== undefined) cleanOp.proposed_body = op.proposed_body;
      if (op.proposed_tags !== undefined) cleanOp.proposed_tags = [...op.proposed_tags];
      if (op.merge_from !== undefined) cleanOp.merge_from = op.merge_from;
      if (op.merge_into !== undefined) cleanOp.merge_into = op.merge_into;

      return {
        ok: true,
        staged: {
          op: cleanOp,
          expected_versions: {},
          drafted: false,
        },
      };
    }

    default: {
      const unknownOp = op as { op?: unknown };
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: `Unknown sleep op '${String(unknownOp.op)}'`,
      };
    }
  }
}

function formatReplacementUrl(rawUrl: string, srcId: string, intoId: string): string {
  const trimmed = rawUrl.trim();
  const suffixIdx = trimmed.search(/[?#]/);
  const pathPart = suffixIdx === -1 ? trimmed : trimmed.slice(0, suffixIdx);
  const suffix = suffixIdx === -1 ? "" : trimmed.slice(suffixIdx);

  const hasMdExt = /\.md$/i.test(pathPart);
  const isRootRelative = pathPart.startsWith("/");
  const hasDotSlash = pathPart.startsWith("./");
  const ext = hasMdExt ? ".md" : "";

  if (isRootRelative) {
    return `/${intoId}${ext}${suffix}`;
  }

  const srcDir = srcId.split("/").slice(0, -1).join("/");
  let rel = posix.relative(srcDir, intoId);
  if (hasDotSlash && !rel.startsWith(".")) {
    rel = `./${rel}`;
  }
  return `${rel}${ext}${suffix}`;
}

interface TextReplacement {
  start: number;
  end: number;
  text: string;
}

function findInlineLinkDestinationSpan(
  body: string,
  nodeStart: number,
  nodeEnd: number,
  lastChildEnd: number | undefined,
): { start: number; end: number } | undefined {
  const searchFrom = lastChildEnd ?? nodeStart + 1;
  const openIdx = body.indexOf("](", searchFrom);
  if (openIdx === -1 || openIdx >= nodeEnd) return undefined;

  let pos = openIdx + 2;
  while (pos < nodeEnd && /[ \t\r\n]/.test(body[pos] ?? "")) pos++;
  if (pos >= nodeEnd) return undefined;

  if (body[pos] === "<") {
    const start = pos + 1;
    const closeAngle = body.indexOf(">", start);
    if (closeAngle === -1 || closeAngle >= nodeEnd) return undefined;
    return { start, end: closeAngle };
  }

  const start = pos;
  let parenDepth = 0;
  while (pos < nodeEnd) {
    const ch = body[pos];
    if (ch === undefined) break;
    if (ch === "\\" && pos + 1 < nodeEnd) {
      pos += 2;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
    } else if (ch === ")") {
      if (parenDepth === 0) break;
      parenDepth--;
    } else if (/[ \t\r\n]/.test(ch)) {
      break;
    }
    pos++;
  }
  return pos > start ? { start, end: pos } : undefined;
}

function findDefinitionDestinationSpan(
  body: string,
  nodeStart: number,
  nodeEnd: number,
): { start: number; end: number } | undefined {
  const colonIdx = body.indexOf("]:", nodeStart + 1);
  if (colonIdx === -1 || colonIdx >= nodeEnd) return undefined;

  let pos = colonIdx + 2;
  while (pos < nodeEnd && /[ \t\r\n]/.test(body[pos] ?? "")) pos++;
  if (pos >= nodeEnd) return undefined;

  if (body[pos] === "<") {
    const start = pos + 1;
    const closeAngle = body.indexOf(">", start);
    if (closeAngle === -1 || closeAngle > nodeEnd) return undefined;
    return { start, end: closeAngle };
  }

  const start = pos;
  while (pos < nodeEnd && !/[ \t\r\n]/.test(body[pos] ?? "")) pos++;
  return pos > start ? { start, end: pos } : undefined;
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

function overlapsSpan(
  spans: readonly { start: number; end: number }[],
  start: number,
  end: number,
): boolean {
  return spans.some((s) => start < s.end && end > s.start);
}

function matchWikiTarget(
  rawTarget: string,
  srcId: string,
  fromId: string,
): "root" | "relative" | undefined {
  const trimmed = rawTarget.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//")) return undefined;
  if (trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return resolveLinkTarget(trimmed, srcId) === fromId ? "relative" : undefined;
  }
  if (resolveLinkTarget(`/${trimmed}`, srcId) === fromId) return "root";
  if (resolveLinkTarget(trimmed, srcId) === fromId) return "relative";
  return undefined;
}

function formatWikiReplacementTarget(
  rawTarget: string,
  matchKind: "root" | "relative",
  srcId: string,
  intoId: string,
): string {
  const leadingWs = /^\s*/.exec(rawTarget)?.[0] ?? "";
  const trailingWs = /\s*$/.exec(rawTarget)?.[0] ?? "";
  const trimmed = rawTarget.trim();
  if (
    matchKind === "relative" &&
    (trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../"))
  ) {
    return `${leadingWs}${formatReplacementUrl(trimmed, srcId, intoId)}${trailingWs}`;
  }
  const suffixIdx = trimmed.search(/[?#]/);
  const pathPart = suffixIdx === -1 ? trimmed : trimmed.slice(0, suffixIdx);
  const suffix = suffixIdx === -1 ? "" : trimmed.slice(suffixIdx);
  const ext = /\.md$/i.test(pathPart) ? ".md" : "";
  return `${leadingWs}${intoId}${ext}${suffix}${trailingWs}`;
}

/**
 * Rewrites Markdown links (inline links and reference definitions) and wikilinks
 * (`[[slug]]` and `[[slug|label]]`) inside `body` belonging to `srcId` that resolve
 * to `fromId` so they resolve to `intoId`.
 * Uses `mdast-util-from-markdown` so links inside code blocks or inline code are untouched.
 */
export function rewriteMarkdownLinks(
  body: string,
  srcId: string,
  fromId: string,
  intoId: string,
): string {
  const tree = fromMarkdown(body);
  const replacements: TextReplacement[] = [];
  const excluded: { start: number; end: number }[] = [];

  const visit = (node: Nodes): void => {
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (typeof start === "number" && typeof end === "number" && end > start) {
        excluded.push({ start, end });
      }
      return;
    }
    if (node.type === "link" || node.type === "definition") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (
        typeof start === "number" &&
        typeof end === "number" &&
        resolveLinkTarget(node.url, srcId) === fromId
      ) {
        const span =
          node.type === "link"
            ? findInlineLinkDestinationSpan(
                body,
                start,
                end,
                node.children[node.children.length - 1]?.position?.end.offset,
              )
            : findDefinitionDestinationSpan(body, start, end);
        if (span) {
          const originalDest = body.slice(span.start, span.end);
          const nextDest = formatReplacementUrl(originalDest, srcId, intoId);
          if (nextDest !== originalDest) {
            replacements.push({ start: span.start, end: span.end, text: nextDest });
            excluded.push({ start: span.start, end: span.end });
          }
        }
      }
    }
    if ("children" in node) {
      for (const child of node.children) visit(child as Nodes);
    }
  };
  visit(tree);

  WIKI_LINK_RE.lastIndex = 0;
  for (let match = WIKI_LINK_RE.exec(body); match !== null; match = WIKI_LINK_RE.exec(body)) {
    const start = match.index;
    const end = start + match[0].length;
    if (isEscaped(body, start) || overlapsSpan(excluded, start, end)) continue;
    const inner = match[1] ?? "";
    const pipeIdx = inner.indexOf("|");
    const rawTarget = pipeIdx === -1 ? inner : inner.slice(0, pipeIdx);
    const labelPart = pipeIdx === -1 ? "" : inner.slice(pipeIdx);
    const matchKind = matchWikiTarget(rawTarget, srcId, fromId);
    if (matchKind === undefined) continue;
    const nextTarget = formatWikiReplacementTarget(rawTarget, matchKind, srcId, intoId);
    const nextWiki = `[[${nextTarget}${labelPart}]]`;
    if (nextWiki !== match[0]) {
      replacements.push({ start, end, text: nextWiki });
      excluded.push({ start, end });
    }
  }
  WIKI_LINK_RE.lastIndex = 0;

  if (replacements.length === 0) return body;
  replacements.sort((a, b) => b.start - a.start);
  let out = body;
  for (const r of replacements) {
    out = `${out.slice(0, r.start)}${r.text}${out.slice(r.end)}`;
  }
  return out;
}

function formatPromoteSource(meta: StagedPromoteMeta | undefined): string {
  if (!meta) return "scratch";
  return meta.scope === "task" && meta.task_id !== ""
    ? `${meta.actor} (${meta.task_id}) / ${meta.key}`
    : `${meta.actor} / ${meta.key}`;
}

/** Formats one sleep op as a single readable Markdown bullet for the dream journal. */
export function formatOpJournalLine(staged: StagedSleepOp): string {
  const { op, drafted } = staged;
  const draftNote = drafted ? " *(staged as draft for human review)*" : "";
  const why = "why" in op && op.why ? ` — ${op.why}` : "";

  switch (op.op) {
    case "rewrite":
      return `- **rewrite** \`${op.id}\`${draftNote}${why}`;
    case "merge":
      return `- **merge** \`${op.from}\` → \`${op.into}\`${draftNote}${why}`;
    case "link": {
      const kindPart = op.kind ? `, kind=${op.kind}` : "";
      return `- **link** \`${op.src}\` → \`${op.dst}\` (weight=${op.weight}${kindPart})${why}`;
    }
    case "salience":
      return `- **salience** \`${op.id}\` = ${op.value}${why}`;
    case "archive":
      return `- **archive** \`${op.id}\`${draftNote}${why}`;
    case "retag":
      return `- **retag** \`${op.id}\` → [${op.tags.join(", ")}]${draftNote}${why}`;
    case "describe_section":
      return `- **describe_section** \`${op.path}/\`${why}`;
    case "promote":
      return `- **promote** \`${op.id}\` *(draft from \`${formatPromoteSource(staged.promote)}\`)*${why}`;
    case "propose": {
      const targetList = op.targets.map((t) => `\`${t}\``).join(", ");
      return `- **propose** (${op.proposal_kind}) \`${op.id}\` on [${targetList}] *(draft proposal)*${why}`;
    }
  }
}

export interface DreamJournalInput {
  summary: string;
  applied: readonly StagedSleepOp[];
  drafted: readonly StagedSleepOp[];
  promoted?: readonly StagedSleepOp[];
  proposals?: readonly StagedSleepOp[];
  conflicts: readonly { op_index: number; id: string; staged: StagedSleepOp }[];
}

/** Generates the Markdown body of the `sleep/<YYYY-MM-DD>` dream journal concept. */
export function renderDreamJournalBody(input: DreamJournalInput): string {
  const lines: string[] = [];
  const trimmedSummary = input.summary.trim();
  if (trimmedSummary !== "") {
    lines.push(trimmedSummary);
  } else {
    lines.push("Automated sleep consolidation summary.");
  }

  lines.push("", "## Applied operations", "");
  if (input.applied.length === 0) {
    lines.push("None.");
  } else {
    for (const item of input.applied) {
      lines.push(formatOpJournalLine(item));
    }
  }

  if (input.proposals && input.proposals.length > 0) {
    lines.push("", "## Proposals for human review", "");
    for (const item of input.proposals) {
      if (item.op.op !== "propose") continue;
      const targetList = item.op.targets.map((t) => `\`${t}\``).join(", ");
      const why = item.op.why ? ` — ${item.op.why}` : "";
      lines.push(`- [${item.op.proposal_kind}] \`${item.op.id}\` (${targetList})${why}`);
    }
  }

  if (input.promoted && input.promoted.length > 0) {
    lines.push("", "## Promoted drafts", "");
    for (const item of input.promoted) {
      if (item.op.op !== "promote") continue;
      const why = item.op.why ? ` — ${item.op.why}` : "";
      lines.push(`- \`${item.op.id}\` (from \`${formatPromoteSource(item.promote)}\`)${why}`);
    }
  }

  if (input.drafted.length > 0) {
    lines.push("", "## Drafted for human review", "");
    for (const item of input.drafted) {
      lines.push(formatOpJournalLine(item));
    }
  }

  if (input.conflicts.length > 0) {
    lines.push("", "## Conflicts skipped", "");
    for (const c of input.conflicts) {
      lines.push(`- op #${c.op_index} (\`${c.id}\`, **${c.staged.op.op}**) — VERSION_CONFLICT`);
    }
  }

  return `${lines.join("\n")}\n`;
}
