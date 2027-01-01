import { createTwoFilesPatch } from "diff";
import {
  type AclView,
  type AclVisibility,
  canReadSectionPath,
  effectiveLiveConceptAccess,
  hasReadRestrictions,
  hasWriteRestrictions,
  loadCurrentAclVisibility,
} from "../acl/index.js";
import {
  type AgentWriteMode,
  type ChangeService,
  contentAuthorOf,
  DEFAULT_LINK_WEIGHT,
} from "../concepts/change-service.js";
import type { ConceptState } from "../concepts/types.js";
import { LoredeskError } from "../errors.js";
import type { ConceptStatus } from "../frontmatter.js";
import { relativeConceptLink } from "../graph/graph-modes.js";
import { formatChangeId, isValidConceptId, parseActorId } from "../ids.js";
import { extractLinks } from "../links.js";
import { DEFAULT_CONCEPT_TYPE } from "../okf/types.js";
import { safeHref } from "../safe-href.js";
import { resolveVerifiedAt } from "../search/ranking.js";
import { stringPosition } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";

import { rewriteMarkdownLinks, type StagedSleepOp } from "./ops.js";

export const SLEEP_REVIEW_PROPOSAL_KINDS = [
  "merge",
  "conflict",
  "promote",
  "stale",
  "link",
  "rewrite",
  "archive",
] as const;

export type SleepReviewProposalKind = (typeof SLEEP_REVIEW_PROPOSAL_KINDS)[number];

/** Accepted kind filter values (normalized kinds plus #155 aliases). */
export const SLEEP_REVIEW_KIND_FILTER_VALUES = [
  ...SLEEP_REVIEW_PROPOSAL_KINDS,
  "dedupe",
  "contradiction",
] as const;

export type SleepReviewKindFilter = (typeof SLEEP_REVIEW_KIND_FILTER_VALUES)[number];

export const SLEEP_PROPOSAL_STATUSES = ["pending", "approved", "rejected", "reverted"] as const;

export type SleepProposalStatus = (typeof SLEEP_PROPOSAL_STATUSES)[number];

/** Kinds that qualify for safe bulk-approve when no target is human-protected. */
export const SAFE_PROPOSAL_KINDS: ReadonlySet<SleepReviewProposalKind> = new Set([
  "promote",
  "stale",
  "link",
]);

export const DEFAULT_SLEEP_PROPOSALS_LIMIT = 50;
export const MAX_SLEEP_PROPOSALS_LIMIT = 200;
const RECENT_DECISIONS_LIMIT = 20;

export interface SleepProposalEvidence {
  label: string;
  value: string;
  href?: string;
}

export interface SleepReviewProposal {
  id: string;
  sleep_id: number;
  kind: SleepReviewProposalKind;
  status: SleepProposalStatus;
  title: string;
  why: string;
  safe: boolean;
  human_protected: boolean;
  targets: string[];
  proposed_body?: string;
  proposed_title?: string;
  proposed_tags?: string[];
  merge_from?: string;
  merge_into?: string;
  diff?: string;
  evidence: SleepProposalEvidence[];
  created_at: string;
  decided_at?: string;
  decided_by?: string;
  decision_change_id?: string;
  note?: string;
  reject_reason?: string;
  reverted_at?: string;
  reverted_by?: string;
  revert_change_id?: string;
}

export interface SleepBriefLastRun {
  sleep_id: number;
  actor: string;
  started_at: string;
  ended_at: string | null;
  change_id?: string;
  report_id?: string;
  concepts_scanned: number;
  ops_applied: number;
  auto_applied: number;
  proposals_created: number;
}

export interface SleepBriefCounts {
  pending: number;
  safe_pending: number;
  approved: number;
  rejected: number;
  reverted: number;
  by_kind: Record<SleepReviewProposalKind, number>;
}

export interface SleepBriefResult {
  sleeper_configured: boolean;
  last_run: SleepBriefLastRun | null;
  counts: SleepBriefCounts;
  proposals: SleepReviewProposal[];
  recent_decisions: SleepReviewProposal[];
}

export interface OrientSleepBrief {
  sleeper_configured: boolean;
  pending_proposals: number;
  safe_proposals: number;
  last_sleep_at: string | null;
  last_sleep_id?: number;
}

export interface SleepBriefOptions {
  status?: "pending" | "all";
  kind?: SleepReviewKindFilter;
  limit?: number;
  acl?: AclView | null;
  sleeperConfigured?: boolean;
}

export interface ListProposalsOptions {
  status?: "pending" | "all";
  kind?: SleepReviewKindFilter;
  limit?: number;
  acl?: AclView | null;
}

export interface ApproveProposalInput {
  proposal_id: string;
  edited_body?: string;
  edited_title?: string;
  note?: string;
}

export interface ApproveProposalResult {
  proposal_id: string;
  status: "approved";
  change_id: string;
  revert_hint: string;
  proposal: SleepReviewProposal;
}

export interface RejectProposalInput {
  proposal_id: string;
  reason?: string;
}

export interface RejectProposalResult {
  proposal_id: string;
  status: "rejected";
  proposal: SleepReviewProposal;
}

export interface ApproveSafeProposalsInput {
  proposal_ids?: string[];
  only_safe?: boolean;
}

export interface SkippedProposal {
  proposal_id: string;
  reason: string;
}

export interface ApproveSafeProposalsResult {
  approved: ApproveProposalResult[];
  skipped: SkippedProposal[];
}

export interface RevertProposalInput {
  proposal_id: string;
  log?: string;
}

export interface RevertProposalResult {
  proposal_id: string;
  status: "reverted";
  reverted_change_id: string;
  revert_change_id?: string;
  proposal: SleepReviewProposal;
}

interface ProposalConceptRow {
  id: string;
  type: string;
  title: string | null;
  description: string | null;
  tags: string;
  extra: string;
  body: string;
  status: ConceptStatus;
  author: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

interface TargetConceptRow {
  id: string;
  type: string;
  title: string | null;
  status: ConceptStatus;
  author: string | null;
  tags: string;
  extra: string;
  body: string;
  version: number;
  updated_at: string;
}

interface ParsedProposalMeta {
  kind: SleepReviewProposalKind;
  status: SleepProposalStatus;
  sleep_id: number;
  targets: string[];
  why: string;
  proposed_body?: string;
  proposed_title?: string;
  proposed_tags?: string[];
  proposed_type?: string;
  merge_from?: string;
  merge_into?: string;
  link_src?: string;
  link_dst?: string;
  link_kind?: string;
  link_weight?: number;
  link_label?: string;
  scratch_source?: string;
  evidence?: SleepProposalEvidence[];
  decided_at?: string;
  decided_by?: string;
  decision_change_id?: string;
  note?: string;
  reject_reason?: string;
  reverted_at?: string;
  reverted_by?: string;
  revert_change_id?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || raw === "{}") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  return items;
}

function parseJsonTags(raw: string | null | undefined): string[] {
  if (!raw || raw === "[]") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Normalizes a proposal kind string, mapping #155 SleepProposeOp kinds
 * (`dedupe` -> `merge`, `contradiction` -> `conflict`) onto canonical review kinds.
 */
export function normalizeSleepProposalKind(raw: unknown): SleepReviewProposalKind | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "dedupe") return "merge";
  if (normalized === "contradiction") return "conflict";
  if ((SLEEP_REVIEW_PROPOSAL_KINDS as readonly string[]).includes(normalized)) {
    return normalized as SleepReviewProposalKind;
  }
  return undefined;
}

/**
 * Checks whether a local/remote sleeper LLM provider appears configured via standard
 * environment variables without importing `loredesk-sleeper`.
 */
export function isSleeperConfiguredFromEnv(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): boolean {
  const vars = [
    "LOREDESK_SLEEP_PROVIDER",
    "LOREDESK_SLEEP_BASE_URL",
    "LOREDESK_LLM_PROVIDER",
    "LOREDESK_LLM_BASE_URL",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OLLAMA_HOST",
  ];
  for (const name of vars) {
    const val = env[name];
    if (typeof val === "string" && val.trim() !== "") {
      return true;
    }
  }
  return false;
}

function parseProposalStatus(raw: unknown): SleepProposalStatus {
  if (typeof raw === "string" && (SLEEP_PROPOSAL_STATUSES as readonly string[]).includes(raw)) {
    return raw as SleepProposalStatus;
  }
  return "pending";
}

function parseEvidenceList(raw: unknown): SleepProposalEvidence[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SleepProposalEvidence[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const label = nonEmptyString(item.label);
    const value = nonEmptyString(item.value);
    if (!label || !value) continue;
    const entry: SleepProposalEvidence = { label, value };
    // #003: never surface an evidence href with an unsafe scheme (javascript:, data:, ...).
    const href = safeHref(nonEmptyString(item.href));
    if (href !== undefined) entry.href = href;
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

function extractProposalMeta(row: ProposalConceptRow): ParsedProposalMeta | undefined {
  const extra = parseJsonObject(row.extra);
  const meta = isPlainObject(extra.proposal) ? extra.proposal : extra;

  const rawKind = meta.kind ?? meta.proposal_kind;
  const kind = normalizeSleepProposalKind(rawKind);
  if (!kind) return undefined;

  const status = parseProposalStatus(meta.status);
  const sleepId =
    typeof meta.sleep_id === "number" && Number.isInteger(meta.sleep_id) && meta.sleep_id >= 0
      ? meta.sleep_id
      : 0;

  const rawTargets = parseStringArray(meta.targets) ?? [];
  const targets: string[] = [];
  const seenTargets = new Set<string>();
  const addTarget = (id: unknown): void => {
    if (typeof id !== "string") return;
    const trimmed = id.trim();
    if (!isValidConceptId(trimmed) || seenTargets.has(trimmed)) return;
    seenTargets.add(trimmed);
    targets.push(trimmed);
  };
  for (const t of rawTargets) addTarget(t);

  const mergeFrom = nonEmptyString(meta.merge_from);
  const mergeInto = nonEmptyString(meta.merge_into);
  const linkSrc = nonEmptyString(meta.link_src);
  const linkDst = nonEmptyString(meta.link_dst);
  if (mergeFrom) addTarget(mergeFrom);
  if (mergeInto) addTarget(mergeInto);
  if (linkSrc) addTarget(linkSrc);
  if (linkDst) addTarget(linkDst);

  const why =
    nonEmptyString(meta.why) ??
    nonEmptyString(row.description) ??
    nonEmptyString(row.body.split(/\r?\n/).find((l) => l.trim() !== "")) ??
    nonEmptyString(row.title) ??
    "Proposed by sleep consolidation";

  const parsed: ParsedProposalMeta = {
    kind,
    status,
    sleep_id: sleepId,
    targets,
    why,
  };
  if (typeof meta.proposed_body === "string") parsed.proposed_body = meta.proposed_body;
  const proposedTitle = nonEmptyString(meta.proposed_title);
  if (proposedTitle !== undefined) parsed.proposed_title = proposedTitle;
  const proposedTags = parseStringArray(meta.proposed_tags);
  if (proposedTags !== undefined) parsed.proposed_tags = proposedTags;
  const proposedType = nonEmptyString(meta.proposed_type);
  if (proposedType !== undefined) parsed.proposed_type = proposedType;
  if (mergeFrom !== undefined && isValidConceptId(mergeFrom)) parsed.merge_from = mergeFrom;
  if (mergeInto !== undefined && isValidConceptId(mergeInto)) parsed.merge_into = mergeInto;
  if (linkSrc !== undefined && isValidConceptId(linkSrc)) parsed.link_src = linkSrc;
  if (linkDst !== undefined && isValidConceptId(linkDst)) parsed.link_dst = linkDst;
  const linkKind = nonEmptyString(meta.link_kind);
  if (linkKind !== undefined) parsed.link_kind = linkKind;
  if (
    typeof meta.link_weight === "number" &&
    Number.isFinite(meta.link_weight) &&
    meta.link_weight >= 0 &&
    meta.link_weight <= 1
  ) {
    parsed.link_weight = meta.link_weight;
  }
  const linkLabel = nonEmptyString(meta.link_label);
  if (linkLabel !== undefined) parsed.link_label = linkLabel;
  const scratchSource = nonEmptyString(meta.scratch_source);
  if (scratchSource !== undefined) parsed.scratch_source = scratchSource;
  const evidence = parseEvidenceList(meta.evidence);
  if (evidence !== undefined) parsed.evidence = evidence;
  const decidedAt = nonEmptyString(meta.decided_at);
  if (decidedAt !== undefined) parsed.decided_at = decidedAt;
  const decidedBy = nonEmptyString(meta.decided_by);
  if (decidedBy !== undefined) parsed.decided_by = decidedBy;
  const decisionChangeId = nonEmptyString(meta.decision_change_id);
  if (decisionChangeId !== undefined) parsed.decision_change_id = decisionChangeId;
  const note = nonEmptyString(meta.note);
  if (note !== undefined) parsed.note = note;
  const rejectReason = nonEmptyString(meta.reject_reason);
  if (rejectReason !== undefined) parsed.reject_reason = rejectReason;
  const revertedAt = nonEmptyString(meta.reverted_at);
  if (revertedAt !== undefined) parsed.reverted_at = revertedAt;
  const revertedBy = nonEmptyString(meta.reverted_by);
  if (revertedBy !== undefined) parsed.reverted_by = revertedBy;
  const revertChangeId = nonEmptyString(meta.revert_change_id);
  if (revertChangeId !== undefined) parsed.revert_change_id = revertChangeId;

  return parsed;
}

function encodeConceptHref(id: string): string {
  return `/concepts/${id
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/")}`;
}

function sanitizeLinkLabel(raw: string, fallback: string): string {
  const clean = raw.replace(/[[\]\r\n]/g, "").trim();
  return clean === "" ? fallback : clean;
}

function buildLinkAppendBody(srcId: string, srcBody: string, dstId: string, label: string): string {
  const rel = relativeConceptLink(srcId, dstId);
  const safeLabel = sanitizeLinkLabel(label, dstId);
  const trimmed = srcBody.replace(/\s+$/, "");
  return trimmed === ""
    ? `See also: [${safeLabel}](${rel})`
    : `${trimmed}\n\nSee also: [${safeLabel}](${rel})`;
}

interface TargetLiveInfo {
  row: TargetConceptRow | undefined;
  humanProtected: boolean;
  verifiedAt: string | undefined;
}

async function inspectTargetLiveInfo(
  tx: Storage,
  id: string,
  cache: Map<string, TargetLiveInfo>,
): Promise<TargetLiveInfo> {
  const cached = cache.get(id);
  if (cached) return cached;

  const row = await tx.get<TargetConceptRow>(
    `SELECT id, type, title, status, author, tags, extra, body, version, updated_at
     FROM concepts WHERE id = ?`,
    [id],
  );
  if (!row) {
    const missing: TargetLiveInfo = {
      row: undefined,
      humanProtected: false,
      verifiedAt: undefined,
    };
    cache.set(id, missing);
    return missing;
  }

  const contentAuthor = await contentAuthorOf(tx, id);
  const effectiveAuthor = contentAuthor ?? row.author;
  const tags = parseJsonTags(row.tags);
  const extra = parseJsonObject(row.extra);
  const verifiedAt = resolveVerifiedAt({
    status: row.status,
    author: effectiveAuthor,
    tags,
    extra,
    updatedAt: row.updated_at,
  });
  const humanProtected =
    (typeof contentAuthor === "string" && contentAuthor.startsWith("human:")) ||
    verifiedAt !== undefined;

  const info: TargetLiveInfo = { row, humanProtected, verifiedAt };
  cache.set(id, info);
  return info;
}

function computeProposalDiff(
  meta: ParsedProposalMeta,
  proposalRow: ProposalConceptRow,
  targetInfos: Map<string, TargetLiveInfo>,
): string | undefined {
  const primaryId =
    meta.kind === "merge"
      ? (meta.merge_into ?? meta.targets[1] ?? meta.targets[0])
      : meta.kind === "link"
        ? (meta.link_src ?? meta.targets[0])
        : meta.targets[0];
  const primaryRow = primaryId ? targetInfos.get(primaryId)?.row : undefined;

  switch (meta.kind) {
    case "merge": {
      const fromId = meta.merge_from ?? meta.targets[0];
      const intoId = meta.merge_into ?? meta.targets[1] ?? meta.targets[0];
      const intoRow = intoId ? targetInfos.get(intoId)?.row : undefined;
      const oldBody = intoRow?.body ?? "";
      const newBody = meta.proposed_body ?? oldBody;
      if (oldBody !== newBody) {
        return createTwoFilesPatch(
          `${intoId ?? "target"} (current)`,
          `${intoId ?? "target"} (merged)`,
          oldBody,
          newBody,
          "",
          "",
          { context: 2 },
        );
      }
      if (fromId && intoId) {
        return createTwoFilesPatch(
          `${fromId} (current)`,
          `${fromId} (archived)`,
          `status: ${targetInfos.get(fromId)?.row?.status ?? "published"}\n`,
          `status: archived\nsuperseded_by: ${intoId}\n`,
          "",
          "",
          { context: 1 },
        );
      }
      return undefined;
    }

    case "conflict":
    case "rewrite": {
      const oldBody = primaryRow?.body ?? "";
      const newBody = meta.proposed_body ?? proposalRow.body;
      return createTwoFilesPatch(
        `${primaryId ?? "target"} (current)`,
        `${primaryId ?? "target"} (proposed)`,
        oldBody,
        newBody,
        "",
        "",
        { context: 2 },
      );
    }

    case "promote": {
      const oldBody = primaryRow?.body ?? "";
      const newBody = meta.proposed_body ?? proposalRow.body;
      return createTwoFilesPatch(
        primaryRow ? `${primaryId} (current)` : "/dev/null",
        `${primaryId ?? "new-concept"} (promoted)`,
        oldBody,
        newBody,
        "",
        "",
        { context: 2 },
      );
    }

    case "stale": {
      const currentStatus = primaryRow?.status ?? "published";
      const existingTags = primaryRow ? parseJsonTags(primaryRow.tags) : [];
      const nextTags = existingTags.some((t) => t.toLowerCase() === "stale")
        ? existingTags
        : [...existingTags, "stale"];
      const beforeMeta = `status: ${currentStatus}\ntags: [${existingTags.join(", ")}]\n`;
      const afterMeta = `status: ${currentStatus}\ntags: [${nextTags.join(", ")}]\nstale: true\n`;
      if (meta.proposed_body !== undefined && meta.proposed_body !== "" && primaryRow) {
        return createTwoFilesPatch(
          `${primaryId ?? "target"} (current)`,
          `${primaryId ?? "target"} (stale)`,
          `${beforeMeta}\n${primaryRow.body}`,
          `${afterMeta}\n${meta.proposed_body}`,
          "",
          "",
          { context: 2 },
        );
      }
      return createTwoFilesPatch(
        `${primaryId ?? "target"} (current)`,
        `${primaryId ?? "target"} (stale)`,
        beforeMeta,
        afterMeta,
        "",
        "",
        { context: 2 },
      );
    }

    case "link": {
      const srcId = meta.link_src ?? meta.targets[0];
      const dstId = meta.link_dst ?? meta.targets[1];
      if (!srcId || !dstId) return undefined;
      const srcRow = targetInfos.get(srcId)?.row;
      const dstRow = targetInfos.get(dstId)?.row;
      const oldBody = srcRow?.body ?? "";
      const newBody =
        meta.proposed_body ??
        buildLinkAppendBody(srcId, oldBody, dstId, meta.link_label ?? dstRow?.title ?? dstId);
      return createTwoFilesPatch(
        `${srcId} (current)`,
        `${srcId} (linked)`,
        oldBody,
        newBody,
        "",
        "",
        { context: 2 },
      );
    }

    case "archive": {
      const currentStatus = primaryRow?.status ?? "published";
      return createTwoFilesPatch(
        `${primaryId ?? "target"} (current)`,
        `${primaryId ?? "target"} (archived)`,
        `status: ${currentStatus}\n`,
        "status: archived\n",
        "",
        "",
        { context: 1 },
      );
    }
  }
}

function buildProposalEvidence(
  meta: ParsedProposalMeta,
  targetInfos: Map<string, TargetLiveInfo>,
): SleepProposalEvidence[] {
  const out: SleepProposalEvidence[] = [];
  const seen = new Set<string>();
  const pushUnique = (item: SleepProposalEvidence): void => {
    const key = `${item.label}::${item.value}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };

  if (meta.evidence) {
    for (const item of meta.evidence) {
      pushUnique({ ...item });
    }
  }

  if (meta.scratch_source) {
    pushUnique({ label: "Scratchpad source", value: meta.scratch_source });
  }

  const formatTargetValue = (id: string, info: TargetLiveInfo | undefined): string => {
    if (!info?.row) return `${id} (new concept)`;
    const parts = [`v${info.row.version}`];
    if (info.humanProtected) parts.push("human-verified");
    else if (info.row.status !== "published") parts.push(info.row.status);
    return `${id} (${parts.join(" · ")})`;
  };

  if (meta.kind === "merge") {
    const fromId = meta.merge_from ?? meta.targets[0];
    const intoId = meta.merge_into ?? meta.targets[1];
    if (fromId) {
      const info = targetInfos.get(fromId);
      const item: SleepProposalEvidence = {
        label: "Duplicate source",
        value: formatTargetValue(fromId, info),
      };
      if (info?.row) item.href = encodeConceptHref(fromId);
      pushUnique(item);
    }
    if (intoId) {
      const info = targetInfos.get(intoId);
      const item: SleepProposalEvidence = {
        label: "Target concept",
        value: formatTargetValue(intoId, info),
      };
      if (info?.row) item.href = encodeConceptHref(intoId);
      pushUnique(item);
    }
  } else {
    for (let i = 0; i < meta.targets.length; i++) {
      const targetId = meta.targets[i];
      if (!targetId) continue;
      const info = targetInfos.get(targetId);
      const label =
        meta.kind === "link"
          ? i === 0
            ? "Source concept"
            : "Linked concept"
          : meta.targets.length === 1
            ? "Target concept"
            : `Concept ${i + 1}`;
      const item: SleepProposalEvidence = {
        label,
        value: formatTargetValue(targetId, info),
      };
      if (info?.row) item.href = encodeConceptHref(targetId);
      pushUnique(item);
    }
  }

  if (meta.sleep_id > 0) {
    pushUnique({ label: "Sleep cycle", value: `sleep #${meta.sleep_id}` });
  }

  return out;
}

async function isProposalReadableUnderAcl(
  tx: Storage,
  acl: AclView,
  visibility: AclVisibility,
  proposalId: string,
  targets: readonly string[],
): Promise<boolean> {
  if (!acl.canRead(proposalId) || !visibility.canReadId(proposalId)) {
    return false;
  }
  for (const target of targets) {
    const existing = await tx.get<{ id: string }>("SELECT id FROM concepts WHERE id = ?", [target]);
    if (existing) {
      if (
        !visibility.canReadId(target) ||
        (await effectiveLiveConceptAccess(tx, acl, target)) === "none"
      ) {
        return false;
      }
    } else if (!acl.canRead(target) || !canReadSectionPath(acl, target)) {
      return false;
    }
  }
  return true;
}

/**
 * #016: true when the concept was created as a proposal by the sleep pipeline (or restored
 * by an admin/local bundle import). Concepts that merely carry type SleepProposal or
 * extra.proposal written through regular writes are never treated as proposals.
 */
async function isServerSleepProposal(tx: Storage, proposalId: string): Promise<boolean> {
  const row = await tx.get<{ concept_id: string }>(
    "SELECT concept_id FROM sleep_proposal_origins WHERE concept_id = ?",
    [proposalId],
  );
  return row !== undefined;
}

/**
 * #016: checks write ACL on concepts that a proposal approval mutates beyond its declared
 * targets (merge rewrites inbound links in other concepts). Hidden concepts yield
 * NOT_FOUND, read-only concepts yield FORBIDDEN, matching assertProposalMutationAcl.
 */
async function assertWriteAccessToMutatedConcept(
  tx: Storage,
  acl: AclView | null,
  proposalId: string,
  conceptId: string,
): Promise<void> {
  if (acl === null) return;
  if (!hasReadRestrictions(acl) && !hasWriteRestrictions(acl)) return;
  const access = await effectiveLiveConceptAccess(tx, acl, conceptId);
  if (access === "none") {
    throw new LoredeskError("NOT_FOUND", `Proposal '${proposalId}' does not exist`, {
      proposal_id: proposalId,
    });
  }
  if (access !== "write") {
    throw new LoredeskError(
      "FORBIDDEN",
      `Write access denied for concept '${conceptId}' whose links would be rewritten by merge proposal '${proposalId}'`,
      { proposal_id: proposalId, concept_id: conceptId },
    );
  }
}

/**
 * #010: in `--agent-writes draft` mode an agent may still review proposals, but approving
 * must not publish content or modify published content (the same boundary ordinary agent
 * writes obey). Rejects with FORBIDDEN before any mutation when approval would:
 * - publish a draft or create a new published concept (promote),
 * - modify, archive, or rewrite links in a published concept,
 * - or update a proposal concept that is itself published.
 * Approvals that only touch draft concepts stay allowed.
 */
async function assertDraftOnlyAgentApproval(
  tx: Storage,
  proposalId: string,
  meta: ParsedProposalMeta,
  proposalStatus: string,
): Promise<void> {
  const blocked = (conceptId: string, reason: string): never => {
    throw new LoredeskError(
      "FORBIDDEN",
      `Agents may not approve sleep proposal '${proposalId}' in draft-only mode: ${reason}`,
      { proposal_id: proposalId, concept_id: conceptId },
    );
  };
  if (proposalStatus === "published") {
    blocked(proposalId, `proposal '${proposalId}' is published`);
  }
  const statusOf = async (id: string): Promise<string | undefined> => {
    const row = await tx.get<{ status: string }>("SELECT status FROM concepts WHERE id = ?", [id]);
    return row?.status;
  };
  const requireNotPublished = async (id: string): Promise<void> => {
    if ((await statusOf(id)) === "published") {
      blocked(id, `approving would modify published concept '${id}'`);
    }
  };

  switch (meta.kind) {
    case "merge": {
      const fromId = meta.merge_from ?? meta.targets[0];
      const intoId = meta.merge_into ?? meta.targets[1];
      if (!fromId || !intoId || fromId === intoId) return;
      await requireNotPublished(fromId);
      await requireNotPublished(intoId);
      const inboundLinkRows = await tx.all<{ src: string }>(
        "SELECT DISTINCT src FROM links WHERE dst = ? AND src <> ? AND src <> ? ORDER BY src ASC",
        [fromId, fromId, intoId],
      );
      const inboundWikiRows = await tx.all<{ src: string }>(
        `SELECT id AS src FROM concepts
         WHERE id <> ? AND id <> ? AND status <> 'draft' AND status <> 'archived'
           AND ${stringPosition(tx.dialect, "body", "'[['")} > 0
         ORDER BY id ASC`,
        [fromId, intoId],
      );
      const inboundIds = [
        ...new Set([...inboundLinkRows.map((r) => r.src), ...inboundWikiRows.map((r) => r.src)]),
      ].sort();
      for (const inboundId of inboundIds) {
        const srcCur = await tx.get<{ status: string; body: string }>(
          "SELECT status, body FROM concepts WHERE id = ?",
          [inboundId],
        );
        if (!srcCur || srcCur.status === "draft" || srcCur.status === "archived") continue;
        const rewritten = rewriteMarkdownLinks(srcCur.body, inboundId, fromId, intoId);
        if (rewritten !== srcCur.body && srcCur.status === "published") {
          blocked(inboundId, `approving would rewrite links in published concept '${inboundId}'`);
        }
      }
      return;
    }
    case "promote": {
      const targetId = meta.targets[0];
      if (!targetId) return;
      const status = await statusOf(targetId);
      if (status === undefined) {
        blocked(targetId, `approving would create published concept '${targetId}'`);
      }
      if (status === "draft" || status === "published") {
        blocked(targetId, `approving would publish or modify concept '${targetId}'`);
      }
      return;
    }
    case "link": {
      const srcId = meta.link_src ?? meta.targets[0];
      if (srcId) await requireNotPublished(srcId);
      return;
    }
    default: {
      for (const targetId of meta.targets.slice(0, 1)) {
        await requireNotPublished(targetId);
      }
    }
  }
}

async function assertProposalMutationAcl(
  tx: Storage,
  acl: AclView | null,
  proposalId: string,
  targets: readonly string[],
): Promise<void> {
  if (acl === null) return;
  if (!hasReadRestrictions(acl) && !hasWriteRestrictions(acl)) return;

  // Check readability first across proposal and all targets so hidden targets always
  // return NOT_FOUND (never FORBIDDEN).
  const propAccess = await effectiveLiveConceptAccess(tx, acl, proposalId);
  if (propAccess === "none") {
    throw new LoredeskError("NOT_FOUND", `Proposal '${proposalId}' does not exist`, {
      proposal_id: proposalId,
    });
  }

  let readOnlyTarget: string | undefined;
  for (const target of targets) {
    const existing = await tx.get<{ id: string }>("SELECT id FROM concepts WHERE id = ?", [target]);
    const access = existing
      ? await effectiveLiveConceptAccess(tx, acl, target)
      : acl.accessFor(target);
    if (access === "none") {
      throw new LoredeskError("NOT_FOUND", `Proposal '${proposalId}' does not exist`, {
        proposal_id: proposalId,
      });
    }
    if (access === "read" && readOnlyTarget === undefined) {
      readOnlyTarget = target;
    }
  }

  if (propAccess === "read") {
    throw new LoredeskError("FORBIDDEN", `Write access denied for proposal '${proposalId}'`, {
      proposal_id: proposalId,
    });
  }
  if (readOnlyTarget !== undefined) {
    throw new LoredeskError(
      "FORBIDDEN",
      `Write access denied for target concept '${readOnlyTarget}'`,
      { proposal_id: proposalId, target: readOnlyTarget },
    );
  }
}

async function hydrateProposal(
  tx: Storage,
  row: ProposalConceptRow,
  meta: ParsedProposalMeta,
  targetCache: Map<string, TargetLiveInfo>,
): Promise<SleepReviewProposal> {
  let humanProtected = false;
  for (const targetId of meta.targets) {
    const info = await inspectTargetLiveInfo(tx, targetId, targetCache);
    if (info.humanProtected) humanProtected = true;
  }

  const safe = SAFE_PROPOSAL_KINDS.has(meta.kind) && !humanProtected;
  const diff = computeProposalDiff(meta, row, targetCache);
  const evidence = buildProposalEvidence(meta, targetCache);

  const proposal: SleepReviewProposal = {
    id: row.id,
    sleep_id: meta.sleep_id,
    kind: meta.kind,
    status: meta.status,
    title: nonEmptyString(row.title) ?? row.id,
    why: meta.why,
    safe,
    human_protected: humanProtected,
    targets: [...meta.targets],
    evidence,
    created_at: row.created_at,
  };

  if (meta.proposed_body !== undefined) proposal.proposed_body = meta.proposed_body;
  if (meta.proposed_title !== undefined) proposal.proposed_title = meta.proposed_title;
  if (meta.proposed_tags !== undefined) proposal.proposed_tags = [...meta.proposed_tags];
  if (meta.merge_from !== undefined) proposal.merge_from = meta.merge_from;
  if (meta.merge_into !== undefined) proposal.merge_into = meta.merge_into;
  if (diff !== undefined) proposal.diff = diff;
  if (meta.decided_at !== undefined) proposal.decided_at = meta.decided_at;
  if (meta.decided_by !== undefined) proposal.decided_by = meta.decided_by;
  if (meta.decision_change_id !== undefined) proposal.decision_change_id = meta.decision_change_id;
  if (meta.note !== undefined) proposal.note = meta.note;
  if (meta.reject_reason !== undefined) proposal.reject_reason = meta.reject_reason;
  if (meta.reverted_at !== undefined) proposal.reverted_at = meta.reverted_at;
  if (meta.reverted_by !== undefined) proposal.reverted_by = meta.reverted_by;
  if (meta.revert_change_id !== undefined) proposal.revert_change_id = meta.revert_change_id;

  return proposal;
}

async function loadAllVisibleProposalsInTx(
  tx: Storage,
  acl: AclView | null,
  precomputedVisibility?: AclVisibility,
): Promise<SleepReviewProposal[]> {
  const rows = await tx.all<ProposalConceptRow>(
    `SELECT id, type, title, description, tags, extra, body, status, author, version, created_at, updated_at
     FROM concepts
     WHERE type = 'SleepProposal' AND status <> 'archived'
       AND id IN (SELECT concept_id FROM sleep_proposal_origins)
     ORDER BY created_at DESC, id ASC`,
  );
  if (rows.length === 0) return [];

  const restrictedAcl = hasReadRestrictions(acl) ? acl : null;
  const visibility =
    restrictedAcl !== null
      ? (precomputedVisibility ?? (await loadCurrentAclVisibility(tx, restrictedAcl)))
      : undefined;

  const targetCache = new Map<string, TargetLiveInfo>();
  const proposals: SleepReviewProposal[] = [];

  for (const row of rows) {
    const meta = extractProposalMeta(row);
    if (!meta) continue;
    if (restrictedAcl !== null && visibility !== undefined) {
      const readable = await isProposalReadableUnderAcl(
        tx,
        restrictedAcl,
        visibility,
        row.id,
        meta.targets,
      );
      if (!readable) continue;
    }
    proposals.push(await hydrateProposal(tx, row, meta, targetCache));
  }

  return proposals;
}

function emptyByKind(): Record<SleepReviewProposalKind, number> {
  return {
    merge: 0,
    conflict: 0,
    promote: 0,
    stale: 0,
    link: 0,
    rewrite: 0,
    archive: 0,
  };
}

function computeCounts(allProposals: readonly SleepReviewProposal[]): SleepBriefCounts {
  const by_kind = emptyByKind();
  let pending = 0;
  let safe_pending = 0;
  let approved = 0;
  let rejected = 0;
  let reverted = 0;

  for (const p of allProposals) {
    switch (p.status) {
      case "pending":
        pending += 1;
        if (p.safe) safe_pending += 1;
        by_kind[p.kind] += 1;
        break;
      case "approved":
        approved += 1;
        break;
      case "rejected":
        rejected += 1;
        break;
      case "reverted":
        reverted += 1;
        break;
    }
  }

  return { pending, safe_pending, approved, rejected, reverted, by_kind };
}

function countScannedFromPacket(rawPacket: string, ops: readonly StagedSleepOp[]): number {
  const seen = new Set<string>();
  try {
    const parsed = JSON.parse(rawPacket) as Record<string, unknown>;
    const addRefArray = (arr: unknown): void => {
      if (!Array.isArray(arr)) return;
      for (const item of arr) {
        if (isPlainObject(item) && typeof item.id === "string") seen.add(item.id);
      }
    };
    addRefArray(parsed.changed);
    addRefArray(parsed.orphans);
    addRefArray(parsed.hot);
    addRefArray(parsed.stale);
    addRefArray(parsed.cold);
    if (Array.isArray(parsed.near_duplicates)) {
      for (const item of parsed.near_duplicates) {
        if (isPlainObject(item)) {
          if (typeof item.a === "string") seen.add(item.a);
          if (typeof item.b === "string") seen.add(item.b);
        }
      }
    }
    if (Array.isArray(parsed.broken_links)) {
      for (const item of parsed.broken_links) {
        if (isPlainObject(item) && typeof item.src === "string") seen.add(item.src);
      }
    }
  } catch {
    // Ignore malformed packet JSON
  }
  for (const item of ops) {
    const { op } = item;
    if (op.op === "propose") {
      for (const t of op.targets) seen.add(t);
    } else if (op.op === "merge") {
      seen.add(op.from);
      seen.add(op.into);
    } else if (op.op === "link") {
      seen.add(op.src);
      seen.add(op.dst);
    } else if ("id" in op && typeof op.id === "string") {
      seen.add(op.id);
    }
  }
  return seen.size;
}

async function loadLastSleepRunInTx(
  tx: Storage,
  acl: AclView | null,
  visibility?: AclVisibility,
): Promise<SleepBriefLastRun | null> {
  const row = await tx.get<{
    id: number;
    actor: string;
    started_at: string;
    ended_at: string | null;
    change_id: number | null;
    report_id: string | null;
    packet: string;
    ops: string;
  }>(
    `SELECT id, actor, started_at, ended_at, change_id, report_id, packet, ops
     FROM sleeps
     WHERE state = 'committed'
     ORDER BY id DESC
     LIMIT 1`,
  );
  if (!row) return null;

  let stagedOps: StagedSleepOp[] = [];
  try {
    const parsed = JSON.parse(row.ops) as unknown;
    if (Array.isArray(parsed)) stagedOps = parsed as StagedSleepOp[];
  } catch {
    stagedOps = [];
  }

  let proposalsCreated = 0;
  let autoApplied = 0;
  for (const item of stagedOps) {
    if (item?.op?.op === "propose") {
      proposalsCreated += 1;
    } else {
      autoApplied += 1;
    }
  }

  const restrictedAcl = hasReadRestrictions(acl) ? acl : null;
  const effectiveVisibility =
    restrictedAcl !== null
      ? (visibility ?? (await loadCurrentAclVisibility(tx, restrictedAcl)))
      : undefined;

  let visibleReportId: string | undefined;
  if (row.report_id !== null) {
    const reportReadable =
      restrictedAcl === null ||
      (restrictedAcl.canRead(row.report_id) &&
        (effectiveVisibility === undefined || effectiveVisibility.canReadId(row.report_id)));
    if (reportReadable) {
      visibleReportId = row.report_id;
    }
  }

  const lastRun: SleepBriefLastRun = {
    sleep_id: row.id,
    actor: row.actor,
    started_at: row.started_at,
    ended_at: row.ended_at,
    concepts_scanned: countScannedFromPacket(row.packet, stagedOps),
    ops_applied: stagedOps.length,
    auto_applied: autoApplied,
    proposals_created: proposalsCreated,
  };
  if (row.change_id !== null && restrictedAcl === null) {
    lastRun.change_id = formatChangeId(row.change_id);
  }
  if (visibleReportId !== undefined) {
    lastRun.report_id = visibleReportId;
  }
  return lastRun;
}

/**
 * Computes the lightweight `sleep_brief` summary for `orient` inside an existing
 * read/write transaction. Callers should omit `sleep_brief` from `orient` when
 * `pending_proposals === 0`.
 */
export async function computeOrientSleepBriefInTx(
  tx: Storage,
  options: {
    acl?: AclView | null;
    visibility?: AclVisibility;
    sleeperConfigured?: boolean;
  } = {},
): Promise<OrientSleepBrief> {
  const acl = options.acl ?? null;
  const allProposals = await loadAllVisibleProposalsInTx(tx, acl, options.visibility);
  const counts = computeCounts(allProposals);
  const lastSleep = await tx.get<{ id: number; started_at: string; ended_at: string | null }>(
    "SELECT id, started_at, ended_at FROM sleeps WHERE state = 'committed' ORDER BY id DESC LIMIT 1",
  );

  const brief: OrientSleepBrief = {
    sleeper_configured: options.sleeperConfigured ?? isSleeperConfiguredFromEnv(),
    pending_proposals: counts.pending,
    safe_proposals: counts.safe_pending,
    last_sleep_at: lastSleep ? (lastSleep.ended_at ?? lastSleep.started_at) : null,
  };
  if (lastSleep) {
    brief.last_sleep_id = lastSleep.id;
  }
  return brief;
}

function clampProposalsLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_SLEEP_PROPOSALS_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SLEEP_PROPOSALS_LIMIT) {
    throw new LoredeskError(
      "INVALID_ARGUMENT",
      `limit must be an integer between 1 and ${MAX_SLEEP_PROPOSALS_LIMIT}`,
      { limit },
    );
  }
  return limit;
}

function filterProposals(
  allProposals: readonly SleepReviewProposal[],
  options: { status?: "pending" | "all"; kind?: SleepReviewKindFilter; limit?: number },
): SleepReviewProposal[] {
  const statusFilter = options.status ?? "pending";
  let kindFilter: SleepReviewProposalKind | undefined;
  if (options.kind !== undefined) {
    kindFilter = normalizeSleepProposalKind(options.kind);
    if (!kindFilter) {
      throw new LoredeskError(
        "INVALID_ARGUMENT",
        `Invalid proposal kind '${String(options.kind)}'`,
        { kind: options.kind },
      );
    }
  }
  const limit = clampProposalsLimit(options.limit);

  const filtered = allProposals.filter((p) => {
    if (statusFilter === "pending" && p.status !== "pending") return false;
    if (kindFilter !== undefined && p.kind !== kindFilter) return false;
    return true;
  });
  return filtered.slice(0, limit);
}

/**
 * Loads the full Morning Brief payload: sleeper status, last run summary, counts,
 * filtered proposals, and recent decisions.
 */
export async function getSleepBrief(
  changes: ChangeService,
  options: SleepBriefOptions = {},
): Promise<SleepBriefResult> {
  const acl = options.acl ?? null;
  const limit = clampProposalsLimit(options.limit);
  // Validate kind filter eagerly before reading
  if (options.kind !== undefined && normalizeSleepProposalKind(options.kind) === undefined) {
    throw new LoredeskError("INVALID_ARGUMENT", `Invalid proposal kind '${String(options.kind)}'`, {
      kind: options.kind,
    });
  }

  return changes.readOnly(async (tx) => {
    const restrictedAcl = hasReadRestrictions(acl) ? acl : null;
    const visibility =
      restrictedAcl !== null ? await loadCurrentAclVisibility(tx, restrictedAcl) : undefined;
    const [allProposals, last_run] = await Promise.all([
      loadAllVisibleProposalsInTx(tx, acl, visibility),
      loadLastSleepRunInTx(tx, acl, visibility),
    ]);

    const counts = computeCounts(allProposals);
    const proposals = filterProposals(allProposals, {
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.kind !== undefined ? { kind: options.kind } : {}),
      limit,
    });
    const recent_decisions = allProposals
      .filter((p) => p.status !== "pending")
      .sort((a, b) => {
        const aTime = a.reverted_at ?? a.decided_at ?? a.created_at;
        const bTime = b.reverted_at ?? b.decided_at ?? b.created_at;
        return bTime.localeCompare(aTime) || a.id.localeCompare(b.id);
      })
      .slice(0, RECENT_DECISIONS_LIMIT);

    return {
      sleeper_configured: options.sleeperConfigured ?? isSleeperConfiguredFromEnv(),
      last_run,
      counts,
      proposals,
      recent_decisions,
    };
  });
}

/** Lists ACL-visible sleep proposals with optional status, kind, and limit filters. */
export async function listSleepProposals(
  changes: ChangeService,
  options: ListProposalsOptions = {},
): Promise<SleepReviewProposal[]> {
  const result = await getSleepBrief(changes, {
    ...(options.status !== undefined ? { status: options.status } : {}),
    ...(options.kind !== undefined ? { kind: options.kind } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.acl !== undefined ? { acl: options.acl } : {}),
  });
  return result.proposals;
}

/** Loads the lightweight `orient.sleep_brief` summary. */
export async function getOrientSleepBrief(
  changes: ChangeService,
  options: { acl?: AclView | null; sleeperConfigured?: boolean } = {},
): Promise<OrientSleepBrief> {
  return changes.readOnly(async (tx) =>
    computeOrientSleepBriefInTx(tx, {
      ...(options.acl !== undefined ? { acl: options.acl } : {}),
      ...(options.sleeperConfigured !== undefined
        ? { sleeperConfigured: options.sleeperConfigured }
        : {}),
    }),
  );
}

function updatedProposalState(current: ConceptState, patch: Record<string, unknown>): ConceptState {
  const prevExtra = { ...current.extra };
  const prevProposal = isPlainObject(prevExtra.proposal) ? { ...prevExtra.proposal } : {};
  return {
    ...current,
    tags: [...current.tags],
    extra: {
      ...prevExtra,
      proposal: {
        ...prevProposal,
        ...patch,
      },
    },
  };
}

/**
 * Atomically approves a pending SleepProposal inside one `ChangeService` transaction:
 * applies the target concept mutation(s), updates the proposal concept with decision
 * metadata and `decision_change_id`, and emits `sleep.proposal.approved`.
 */
export async function approveSleepProposal(
  changes: ChangeService,
  actor: string,
  input: ApproveProposalInput,
  options: { acl?: AclView | null; agentWrites?: AgentWriteMode } = {},
): Promise<ApproveProposalResult> {
  const ref = parseActorId(actor);
  const proposalId = input.proposal_id?.trim();
  if (!proposalId || !isValidConceptId(proposalId)) {
    throw new LoredeskError("INVALID_ID", `Invalid proposal_id '${String(input.proposal_id)}'`, {
      proposal_id: input.proposal_id,
    });
  }
  const acl = options.acl ?? null;
  const draftOnlyAgent = options.agentWrites === "draft" && ref.kind === "agent";

  return changes.transact(
    ref.id,
    "sleep",
    `approve sleep proposal ${proposalId}`,
    async (scope) => {
      const tx = scope.tx;
      const currentProp = await scope.load(proposalId);
      if (
        currentProp?.row.type !== "SleepProposal" ||
        !(await isServerSleepProposal(tx, proposalId))
      ) {
        throw new LoredeskError("NOT_FOUND", `Proposal '${proposalId}' does not exist`, {
          proposal_id: proposalId,
        });
      }

      const meta = extractProposalMeta(currentProp.row);
      if (!meta) {
        throw new LoredeskError("NOT_FOUND", `Proposal '${proposalId}' does not exist`, {
          proposal_id: proposalId,
        });
      }

      await assertProposalMutationAcl(tx, acl, proposalId, meta.targets);

      if (meta.status !== "pending") {
        throw new LoredeskError(
          "INVALID_TRANSITION",
          `Proposal '${proposalId}' cannot be approved from status '${meta.status}'`,
          { proposal_id: proposalId, status: meta.status },
        );
      }

      if (draftOnlyAgent) {
        await assertDraftOnlyAgentApproval(tx, proposalId, meta, currentProp.row.status);
      }

      // Apply target mutation(s) according to normalized proposal kind.
      switch (meta.kind) {
        case "merge": {
          const fromId = meta.merge_from ?? meta.targets[0];
          const intoId = meta.merge_into ?? meta.targets[1];
          if (!fromId || !intoId || fromId === intoId) {
            throw new LoredeskError(
              "INVALID_INPUT",
              `Merge proposal '${proposalId}' requires two distinct targets`,
              { proposal_id: proposalId },
            );
          }
          const fromCur = await scope.load(fromId);
          if (!fromCur) {
            throw new LoredeskError("NOT_FOUND", `Source concept '${fromId}' does not exist`, {
              id: fromId,
            });
          }
          if (fromCur.row.status === "archived") {
            throw new LoredeskError(
              "INVALID_TRANSITION",
              `Source concept '${fromId}' is already archived`,
              { id: fromId },
            );
          }
          const intoCur = await scope.load(intoId);
          if (!intoCur) {
            throw new LoredeskError("NOT_FOUND", `Target concept '${intoId}' does not exist`, {
              id: intoId,
            });
          }
          if (intoCur.row.status === "archived") {
            throw new LoredeskError(
              "INVALID_TRANSITION",
              `Target concept '${intoId}' is archived`,
              { id: intoId },
            );
          }

          const nextInto: ConceptState = {
            ...intoCur.state,
            tags:
              meta.proposed_tags !== undefined
                ? [...new Set([...intoCur.state.tags, ...meta.proposed_tags])]
                : [...intoCur.state.tags],
            extra: { ...intoCur.state.extra },
            body: input.edited_body ?? meta.proposed_body ?? intoCur.state.body,
          };
          const nextTitle = input.edited_title ?? meta.proposed_title;
          if (nextTitle !== undefined) nextInto.title = nextTitle;
          await scope.put(intoId, nextInto);

          // Rewire inbound Markdown links and wikilinks from merge_from -> merge_into.
          const inboundLinkRows = await tx.all<{ src: string }>(
            "SELECT DISTINCT src FROM links WHERE dst = ? AND src <> ? AND src <> ? ORDER BY src ASC",
            [fromId, fromId, intoId],
          );
          const inboundWikiRows = await tx.all<{ src: string }>(
            `SELECT id AS src FROM concepts
             WHERE id <> ? AND id <> ? AND status <> 'draft' AND status <> 'archived'
               AND ${stringPosition(tx.dialect, "body", "'[['")} > 0
             ORDER BY id ASC`,
            [fromId, intoId],
          );
          const inboundIds = [
            ...new Set([
              ...inboundLinkRows.map((r) => r.src),
              ...inboundWikiRows.map((r) => r.src),
            ]),
          ].sort();
          for (const inboundId of inboundIds) {
            const srcCur = await scope.load(inboundId);
            if (!srcCur || srcCur.row.status === "draft" || srcCur.row.status === "archived") {
              continue;
            }
            const rewritten = rewriteMarkdownLinks(srcCur.state.body, inboundId, fromId, intoId);
            if (rewritten !== srcCur.state.body) {
              // #016: the approver must be allowed to write every concept whose links change.
              await assertWriteAccessToMutatedConcept(tx, acl, proposalId, inboundId);
              await scope.put(inboundId, {
                ...srcCur.state,
                tags: [...srcCur.state.tags],
                extra: { ...srcCur.state.extra },
                body: rewritten,
              });
            }
          }

          const prevLoredesk = isPlainObject(fromCur.state.extra.loredesk)
            ? fromCur.state.extra.loredesk
            : {};
          await scope.put(fromId, {
            ...fromCur.state,
            tags: [...fromCur.state.tags],
            extra: {
              ...fromCur.state.extra,
              superseded_by: intoId,
              loredesk: {
                ...prevLoredesk,
                merged_into: intoId,
                superseded_by: intoId,
              },
            },
            status: "archived",
          });
          break;
        }

        case "stale": {
          const targetId = meta.targets[0];
          if (!targetId) {
            throw new LoredeskError(
              "INVALID_INPUT",
              `Stale proposal '${proposalId}' has no target concept`,
              { proposal_id: proposalId },
            );
          }
          const cur = await scope.load(targetId);
          if (!cur) {
            throw new LoredeskError("NOT_FOUND", `Target concept '${targetId}' does not exist`, {
              id: targetId,
            });
          }
          const tags = [...cur.state.tags];
          if (!tags.some((t) => t.toLowerCase() === "stale")) {
            tags.push("stale");
          }
          if (meta.proposed_tags) {
            for (const tag of meta.proposed_tags) {
              if (!tags.includes(tag)) tags.push(tag);
            }
          }
          const nextExtra: Record<string, unknown> = {
            ...cur.state.extra,
            stale: true,
          };
          if (nextExtra.stale_reason === undefined && meta.why) {
            nextExtra.stale_reason = meta.why;
          }
          const next: ConceptState = {
            ...cur.state,
            tags,
            extra: nextExtra,
            body:
              input.edited_body !== undefined
                ? input.edited_body
                : meta.proposed_body !== undefined && meta.proposed_body !== ""
                  ? meta.proposed_body
                  : cur.state.body,
          };
          if (input.edited_title !== undefined) {
            next.title = input.edited_title;
          } else if (meta.proposed_title !== undefined) {
            next.title = meta.proposed_title;
          }
          await scope.put(targetId, next);
          break;
        }

        case "promote": {
          const targetId = meta.targets[0];
          if (!targetId) {
            throw new LoredeskError(
              "INVALID_INPUT",
              `Promote proposal '${proposalId}' has no target concept`,
              { proposal_id: proposalId },
            );
          }
          const cur = await scope.load(targetId);
          if (cur) {
            const next: ConceptState = {
              ...cur.state,
              tags:
                meta.proposed_tags !== undefined
                  ? [...new Set([...cur.state.tags, ...meta.proposed_tags])]
                  : [...cur.state.tags],
              extra: { ...cur.state.extra },
              body: input.edited_body ?? meta.proposed_body ?? cur.state.body,
              status: cur.state.status === "draft" ? "published" : cur.state.status,
            };
            const nextTitle = input.edited_title ?? meta.proposed_title;
            if (nextTitle !== undefined) next.title = nextTitle;
            await scope.put(targetId, next);
          } else {
            const next: ConceptState = {
              type: meta.proposed_type ?? DEFAULT_CONCEPT_TYPE,
              tags: meta.proposed_tags !== undefined ? [...meta.proposed_tags] : [],
              extra: {},
              status: "published",
              body: input.edited_body ?? meta.proposed_body ?? currentProp.row.body,
            };
            const title =
              input.edited_title ?? meta.proposed_title ?? nonEmptyString(currentProp.row.title);
            if (title !== undefined) next.title = title;
            await scope.put(targetId, next);
          }
          break;
        }

        case "link": {
          const srcId = meta.link_src ?? meta.targets[0];
          const dstId = meta.link_dst ?? meta.targets[1];
          if (!srcId || !dstId || srcId === dstId) {
            throw new LoredeskError(
              "INVALID_INPUT",
              `Link proposal '${proposalId}' requires distinct source and destination targets`,
              { proposal_id: proposalId },
            );
          }
          const srcCur = await scope.load(srcId);
          if (!srcCur) {
            throw new LoredeskError("NOT_FOUND", `Source concept '${srcId}' does not exist`, {
              id: srcId,
            });
          }
          const dstCur = await scope.load(dstId);
          if (!dstCur) {
            throw new LoredeskError("NOT_FOUND", `Target concept '${dstId}' does not exist`, {
              id: dstId,
            });
          }
          const existingLinks = extractLinks(srcCur.state.body, srcId);
          const alreadyLinked = existingLinks.some((l) => l.dst === dstId);
          const nextBody =
            input.edited_body !== undefined
              ? input.edited_body
              : meta.proposed_body !== undefined && meta.proposed_body !== ""
                ? meta.proposed_body
                : alreadyLinked
                  ? srcCur.state.body
                  : buildLinkAppendBody(
                      srcId,
                      srcCur.state.body,
                      dstId,
                      meta.link_label ?? dstCur.state.title ?? dstId,
                    );
          const nextSrc: ConceptState = {
            ...srcCur.state,
            tags: [...srcCur.state.tags],
            extra: { ...srcCur.state.extra },
            body: nextBody,
          };
          if (input.edited_title !== undefined) nextSrc.title = input.edited_title;
          await scope.put(srcId, nextSrc);
          if (meta.link_weight !== undefined || meta.link_kind !== undefined) {
            await scope.setLinkMetadata(
              srcId,
              dstId,
              meta.link_weight ?? DEFAULT_LINK_WEIGHT,
              meta.link_kind ?? null,
            );
          }
          break;
        }

        case "rewrite":
        case "conflict": {
          const targetId = meta.targets[0];
          if (!targetId) {
            throw new LoredeskError(
              "INVALID_INPUT",
              `Proposal '${proposalId}' has no target concept`,
              { proposal_id: proposalId },
            );
          }
          const cur = await scope.load(targetId);
          if (!cur) {
            throw new LoredeskError("NOT_FOUND", `Target concept '${targetId}' does not exist`, {
              id: targetId,
            });
          }
          if (cur.row.status === "archived") {
            throw new LoredeskError(
              "INVALID_TRANSITION",
              `Target concept '${targetId}' is archived`,
              { id: targetId },
            );
          }
          const next: ConceptState = {
            ...cur.state,
            tags: meta.proposed_tags !== undefined ? [...meta.proposed_tags] : [...cur.state.tags],
            extra: { ...cur.state.extra },
            body: input.edited_body ?? meta.proposed_body ?? cur.state.body,
          };
          const nextTitle = input.edited_title ?? meta.proposed_title;
          if (nextTitle !== undefined) next.title = nextTitle;
          await scope.put(targetId, next);
          break;
        }

        case "archive": {
          const targetId = meta.targets[0];
          if (!targetId) {
            throw new LoredeskError(
              "INVALID_INPUT",
              `Archive proposal '${proposalId}' has no target concept`,
              { proposal_id: proposalId },
            );
          }
          const cur = await scope.load(targetId);
          if (!cur) {
            throw new LoredeskError("NOT_FOUND", `Target concept '${targetId}' does not exist`, {
              id: targetId,
            });
          }
          if (cur.row.status === "archived") {
            throw new LoredeskError(
              "INVALID_TRANSITION",
              `Target concept '${targetId}' is already archived`,
              { id: targetId },
            );
          }
          const next: ConceptState = {
            ...cur.state,
            tags: [...cur.state.tags],
            extra: { ...cur.state.extra },
            body: input.edited_body ?? cur.state.body,
            status: "archived",
          };
          if (input.edited_title !== undefined) next.title = input.edited_title;
          await scope.put(targetId, next);
          break;
        }
      }

      const decisionChangeId = scope.change();
      if (decisionChangeId === undefined) {
        throw new Error(`Approving proposal '${proposalId}' did not open a change`);
      }

      const trimmedNote = nonEmptyString(input.note);
      const proposalPatch: Record<string, unknown> = {
        status: "approved",
        decided_at: scope.now,
        decided_by: ref.id,
        decision_change_id: decisionChangeId,
      };
      if (trimmedNote !== undefined) proposalPatch.note = trimmedNote;

      await scope.put(proposalId, updatedProposalState(currentProp.state, proposalPatch));
      await scope.event("sleep.proposal.approved", proposalId, {
        proposal_id: proposalId,
        kind: meta.kind,
        targets: [...meta.targets],
        change_id: decisionChangeId,
        ...(trimmedNote !== undefined ? { note: trimmedNote } : {}),
      });

      const reloaded = await tx.get<ProposalConceptRow>(
        `SELECT id, type, title, description, tags, extra, body, status, author, version, created_at, updated_at
         FROM concepts WHERE id = ?`,
        [proposalId],
      );
      if (!reloaded) {
        throw new Error(`Proposal '${proposalId}' missing after approval`);
      }
      const updatedMeta = extractProposalMeta(reloaded);
      if (!updatedMeta) {
        throw new Error(`Proposal '${proposalId}' metadata corrupted after approval`);
      }
      const proposal = await hydrateProposal(tx, reloaded, updatedMeta, new Map());

      return {
        proposal_id: proposalId,
        status: "approved",
        change_id: decisionChangeId,
        revert_hint: `Revert with sleep_review(action: "revert", proposal_id: "${proposalId}") or revert(target: "${decisionChangeId}")`,
        proposal,
      };
    },
  );
}

/**
 * Rejects a pending SleepProposal without modifying any target concept.
 * Updates only the SleepProposal concept and emits `sleep.proposal.rejected`.
 */
export async function rejectSleepProposal(
  changes: ChangeService,
  actor: string,
  input: RejectProposalInput,
  options: { acl?: AclView | null } = {},
): Promise<RejectProposalResult> {
  const ref = parseActorId(actor);
  const proposalId = input.proposal_id?.trim();
  if (!proposalId || !isValidConceptId(proposalId)) {
    throw new LoredeskError("INVALID_ID", `Invalid proposal_id '${String(input.proposal_id)}'`, {
      proposal_id: input.proposal_id,
    });
  }
  const acl = options.acl ?? null;

  return changes.transact(ref.id, "sleep", `reject sleep proposal ${proposalId}`, async (scope) => {
    const tx = scope.tx;
    const currentProp = await scope.load(proposalId);
    if (
      currentProp?.row.type !== "SleepProposal" ||
      !(await isServerSleepProposal(tx, proposalId))
    ) {
      throw new LoredeskError("NOT_FOUND", `Proposal '${proposalId}' does not exist`, {
        proposal_id: proposalId,
      });
    }

    const meta = extractProposalMeta(currentProp.row);
    if (!meta) {
      throw new LoredeskError("NOT_FOUND", `Proposal '${proposalId}' does not exist`, {
        proposal_id: proposalId,
      });
    }

    await assertProposalMutationAcl(tx, acl, proposalId, meta.targets);

    if (meta.status !== "pending") {
      throw new LoredeskError(
        "INVALID_TRANSITION",
        `Proposal '${proposalId}' cannot be rejected from status '${meta.status}'`,
        { proposal_id: proposalId, status: meta.status },
      );
    }

    const trimmedReason = nonEmptyString(input.reason);
    const proposalPatch: Record<string, unknown> = {
      status: "rejected",
      decided_at: scope.now,
      decided_by: ref.id,
    };
    if (trimmedReason !== undefined) proposalPatch.reject_reason = trimmedReason;

    await scope.put(proposalId, updatedProposalState(currentProp.state, proposalPatch));
    await scope.event("sleep.proposal.rejected", proposalId, {
      proposal_id: proposalId,
      kind: meta.kind,
      targets: [...meta.targets],
      ...(trimmedReason !== undefined ? { reason: trimmedReason } : {}),
    });

    const reloaded = await tx.get<ProposalConceptRow>(
      `SELECT id, type, title, description, tags, extra, body, status, author, version, created_at, updated_at
         FROM concepts WHERE id = ?`,
      [proposalId],
    );
    if (!reloaded) {
      throw new Error(`Proposal '${proposalId}' missing after rejection`);
    }
    const updatedMeta = extractProposalMeta(reloaded);
    if (!updatedMeta) {
      throw new Error(`Proposal '${proposalId}' metadata corrupted after rejection`);
    }
    const proposal = await hydrateProposal(tx, reloaded, updatedMeta, new Map());

    return {
      proposal_id: proposalId,
      status: "rejected",
      proposal,
    };
  });
}

/**
 * Bulk-approves safe proposals while strictly enforcing safety invariants:
 * - NEVER approves any proposal with `human_protected === true`
 * - NEVER approves any proposal with `kind === "conflict"`
 * - When `only_safe !== false` (default true), NEVER approves any proposal with `safe !== true`
 */
export async function approveSafeSleepProposals(
  changes: ChangeService,
  actor: string,
  input: ApproveSafeProposalsInput = {},
  options: { acl?: AclView | null; agentWrites?: AgentWriteMode } = {},
): Promise<ApproveSafeProposalsResult> {
  parseActorId(actor);
  const acl = options.acl ?? null;
  const onlySafe = input.only_safe !== false;

  const allVisible = await changes.readOnly(async (tx) => loadAllVisibleProposalsInTx(tx, acl));
  const byId = new Map(allVisible.map((p) => [p.id, p]));

  const approved: ApproveProposalResult[] = [];
  const skipped: SkippedProposal[] = [];

  const candidateIds: string[] =
    input.proposal_ids !== undefined
      ? [...new Set(input.proposal_ids)]
      : allVisible.filter((p) => p.status === "pending").map((p) => p.id);

  for (const proposalId of candidateIds) {
    const proposal = byId.get(proposalId);
    if (!proposal) {
      skipped.push({ proposal_id: proposalId, reason: "not_found" });
      continue;
    }
    if (proposal.status !== "pending") {
      skipped.push({ proposal_id: proposalId, reason: `already_${proposal.status}` });
      continue;
    }
    // Hard safety invariants: NEVER bulk-approve human-protected or conflict proposals.
    if (proposal.human_protected) {
      skipped.push({ proposal_id: proposalId, reason: "human_protected" });
      continue;
    }
    if (proposal.kind === "conflict") {
      skipped.push({ proposal_id: proposalId, reason: "conflict_requires_explicit_approval" });
      continue;
    }
    if (onlySafe && !proposal.safe) {
      skipped.push({ proposal_id: proposalId, reason: "not_safe" });
      continue;
    }

    try {
      const result = await approveSleepProposal(
        changes,
        actor,
        { proposal_id: proposalId },
        {
          acl,
          ...(options.agentWrites !== undefined ? { agentWrites: options.agentWrites } : {}),
        },
      );
      approved.push(result);
    } catch (error) {
      if (error instanceof LoredeskError) {
        skipped.push({ proposal_id: proposalId, reason: error.code.toLowerCase() });
      } else {
        throw error;
      }
    }
  }

  return { approved, skipped };
}

/**
 * Atomically reverts an approved SleepProposal by calling `ChangeService.revert` on
 * its recorded `decision_change_id`, restoring all target concepts to their exact
 * pre-approval state, then marks the proposal as `"reverted"` and emits
 * `sleep.proposal.reverted`.
 */
export async function revertSleepProposal(
  changes: ChangeService,
  actor: string,
  input: RevertProposalInput,
  options: { acl?: AclView | null } = {},
): Promise<RevertProposalResult> {
  const ref = parseActorId(actor);
  const proposalId = input.proposal_id?.trim();
  if (!proposalId || !isValidConceptId(proposalId)) {
    throw new LoredeskError("INVALID_ID", `Invalid proposal_id '${String(input.proposal_id)}'`, {
      proposal_id: input.proposal_id,
    });
  }
  const acl = options.acl ?? null;

  // Validate proposal state, decision_change_id, and ACL write access before reverting.
  const precheck = await changes.readOnly(async (tx) => {
    const row = await tx.get<ProposalConceptRow>(
      `SELECT id, type, title, description, tags, extra, body, status, author, version, created_at, updated_at
       FROM concepts WHERE id = ?`,
      [proposalId],
    );
    if (row?.type !== "SleepProposal" || !(await isServerSleepProposal(tx, proposalId))) {
      throw new LoredeskError("NOT_FOUND", `Proposal '${proposalId}' does not exist`, {
        proposal_id: proposalId,
      });
    }
    const meta = extractProposalMeta(row);
    if (!meta) {
      throw new LoredeskError("NOT_FOUND", `Proposal '${proposalId}' does not exist`, {
        proposal_id: proposalId,
      });
    }
    await assertProposalMutationAcl(tx, acl, proposalId, meta.targets);

    if (meta.status !== "approved" || !meta.decision_change_id) {
      throw new LoredeskError(
        "INVALID_TRANSITION",
        `Proposal '${proposalId}' cannot be reverted from status '${meta.status}'`,
        { proposal_id: proposalId, status: meta.status },
      );
    }
    return {
      meta,
      decisionChangeId: meta.decision_change_id,
    };
  });

  const revertResult = await changes.revert(ref.id, precheck.decisionChangeId, {
    ...(input.log !== undefined
      ? { log: input.log }
      : { log: `revert sleep proposal ${proposalId}` }),
    acl,
  });

  return changes.transact(
    ref.id,
    "sleep",
    `mark sleep proposal ${proposalId} reverted`,
    async (scope) => {
      const tx = scope.tx;
      const currentProp = await scope.load(proposalId);
      if (!currentProp) {
        throw new LoredeskError("NOT_FOUND", `Proposal '${proposalId}' does not exist`, {
          proposal_id: proposalId,
        });
      }

      const patch: Record<string, unknown> = {
        status: "reverted",
        decided_at: precheck.meta.decided_at,
        decided_by: precheck.meta.decided_by,
        decision_change_id: precheck.decisionChangeId,
        reverted_at: scope.now,
        reverted_by: ref.id,
      };
      if (precheck.meta.note !== undefined) patch.note = precheck.meta.note;
      if (revertResult.change !== undefined) patch.revert_change_id = revertResult.change;

      await scope.put(proposalId, updatedProposalState(currentProp.state, patch));
      await scope.event("sleep.proposal.reverted", proposalId, {
        proposal_id: proposalId,
        kind: precheck.meta.kind,
        targets: [...precheck.meta.targets],
        reverted_change_id: precheck.decisionChangeId,
        ...(revertResult.change !== undefined ? { revert_change_id: revertResult.change } : {}),
      });

      const reloaded = await tx.get<ProposalConceptRow>(
        `SELECT id, type, title, description, tags, extra, body, status, author, version, created_at, updated_at
         FROM concepts WHERE id = ?`,
        [proposalId],
      );
      if (!reloaded) {
        throw new Error(`Proposal '${proposalId}' missing after revert`);
      }
      const updatedMeta = extractProposalMeta(reloaded);
      if (!updatedMeta) {
        throw new Error(`Proposal '${proposalId}' metadata corrupted after revert`);
      }
      const proposal = await hydrateProposal(tx, reloaded, updatedMeta, new Map());

      const out: RevertProposalResult = {
        proposal_id: proposalId,
        status: "reverted",
        reverted_change_id: precheck.decisionChangeId,
        proposal,
      };
      if (revertResult.change !== undefined) {
        out.revert_change_id = revertResult.change;
      }
      return out;
    },
  );
}
