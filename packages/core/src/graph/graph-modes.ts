import {
  type AclAccess,
  type AclRule,
  type AclView,
  ANONYMOUS_ACL_ACTOR,
  aclAccessRank,
  canReadConceptState,
  effectiveLiveConceptAccess,
  hasReadRestrictions,
  hasWriteRestrictions,
  loadCurrentAclVisibility,
  matchesAclPrefix,
} from "../acl/index.js";
import type { Clock } from "../clock.js";
import { fallbackPublicConcepts } from "../concepts/asof.js";
import type { ChangeService, ConceptRow } from "../concepts/change-service.js";
import { stateFromRow } from "../concepts/change-service.js";
import { decodeMeta } from "../concepts/revisions.js";
import type { ConceptState, WriteInput } from "../concepts/types.js";
import { LoredeskError } from "../errors.js";
import type { ConceptStatus } from "../frontmatter.js";
import { formatChangeId, parseActorId, validateConceptId } from "../ids.js";
import { extractLinks, extractLinksWithUrls } from "../links.js";
import { foldDiacritics } from "../search/fold.js";
import type { Storage } from "../storage/types.js";
import {
  DEFAULT_EDGE_WEIGHT,
  DEFAULT_GRAPH_LIMIT,
  DEFAULT_SALIENCE,
  folderOf,
  MAX_GRAPH_LIMIT,
} from "./graph-service.js";

export const DEFAULT_LAST_NIGHT_LIMIT = 2000;
export const MAX_LAST_NIGHT_LIMIT = 5000;
export const DEFAULT_HEALTH_LIMIT = 100;
export const MAX_HEALTH_LIMIT = 500;
export const DEFAULT_ISLAND_MAX_SIZE = 3;
export const MIN_ISLAND_MAX_SIZE = 2;
export const MAX_ISLAND_MAX_SIZE = 10;

export const HEAT_WINDOWS = ["7d", "30d", "90d", "all"] as const;
export type GraphHeatWindow = (typeof HEAT_WINDOWS)[number];
export const DEFAULT_HEAT_WINDOW: GraphHeatWindow = "30d";

const DUP_MIN_TOKEN_LEN = 3;
const DUP_MAX_BUCKET_SIZE = 50;
const DUP_MAX_CANDIDATES_PER_NODE = 20;
const DUP_MIN_SIMILARITY = 0.5;
const SQL_IN_CHUNK_SIZE = 500;
const DAY_MS = 86_400_000;

export type GraphLastNightNodeAction =
  "added" | "updated" | "archived" | "salience_up" | "salience_down";

export type GraphLastNightEdgeAction = "strengthened" | "weakened" | "retyped" | "added";

export interface GraphLastNightQuery {
  sleep_id?: number;
  include_archived?: boolean;
  limit?: number;
}

export interface GraphLastNightSleep {
  id: number;
  change_id: string;
  started_at: string;
  ended_at: string | null;
  report_id?: string;
}

export interface GraphLastNightNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  action: GraphLastNightNodeAction;
  version?: number;
  before_salience?: number;
  after_salience?: number;
  salience_delta?: number;
}

export interface GraphLastNightEdge {
  source: string;
  target: string;
  action: GraphLastNightEdgeAction;
  before_weight: number | null;
  after_weight: number | null;
  before_kind: string | null;
  after_kind: string | null;
}

export interface GraphLastNightSummary {
  added: number;
  updated: number;
  archived: number;
  salience_up: number;
  salience_down: number;
  links_changed: number;
}

export interface GraphLastNightResult {
  sleep: GraphLastNightSleep | null;
  nodes: GraphLastNightNode[];
  edges: GraphLastNightEdge[];
  truncated: boolean;
  total_nodes: number;
  summary: GraphLastNightSummary;
}

export interface GraphHealthQuery {
  folders?: string[];
  types?: string[];
  include_archived?: boolean;
  limit?: number;
  island_max_size?: number;
}

export interface GraphHealthOrphan {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  reads: number;
}

export interface GraphHealthIslandNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
}

export interface GraphHealthIsland {
  id: string;
  size: number;
  nodes: GraphHealthIslandNode[];
}

export type GraphHealthDuplicateReason = "same_title" | "same_slug" | "similar_title";

export interface GraphHealthDuplicate {
  a: string;
  b: string;
  a_title?: string;
  b_title?: string;
  similarity: number;
  reason: GraphHealthDuplicateReason;
}

export interface GraphHealthSummary {
  total_nodes: number;
  orphan_count: number;
  island_count: number;
  island_node_count: number;
  duplicate_count: number;
}

export interface GraphHealthResult {
  orphans: GraphHealthOrphan[];
  islands: GraphHealthIsland[];
  duplicates: GraphHealthDuplicate[];
  summary: GraphHealthSummary;
}

export type GraphHealthFixInput =
  | {
      action: "link";
      source: string;
      target: string;
      label?: string;
      message?: string;
    }
  | {
      action: "archive";
      id: string;
      message?: string;
    }
  | {
      action: "merge_duplicate";
      keep: string;
      archive: string;
      message?: string;
    };

export type GraphHealthFixResult =
  | {
      action: "link";
      change_id: string;
      source: string;
      target: string;
      already_linked: boolean;
    }
  | {
      action: "archive";
      change_id: string;
      id: string;
    }
  | {
      action: "merge_duplicate";
      keep: string;
      archive: string;
      keep_change_id?: string;
      archive_change_id: string;
    };

export interface GraphAgentViewQuery {
  actor?: string;
  folders?: string[];
  types?: string[];
  include_archived?: boolean;
  limit?: number;
}

export interface GraphAgentViewNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  access: AclAccess;
  matched_prefix: string | null;
}

export interface GraphAgentViewSummary {
  total_nodes: number;
  write_count: number;
  read_count: number;
  none_count: number;
}

export interface GraphAgentViewResult {
  actor: string;
  rules: AclRule[];
  nodes: GraphAgentViewNode[];
  summary: GraphAgentViewSummary;
  truncated: boolean;
}

export interface GraphHeatQuery {
  window?: GraphHeatWindow;
  folders?: string[];
  types?: string[];
  include_archived?: boolean;
  limit?: number;
}

export interface GraphHeatNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  heat: number;
  reads: number;
  window_events: number;
  cited_by_tasks: number;
  last_read_at?: string;
}

export interface GraphHeatResult {
  window: GraphHeatWindow;
  since?: string;
  max_raw: number;
  nodes: GraphHeatNode[];
  truncated: boolean;
  total_nodes: number;
}

export interface GraphModeVisibilityOptions {
  excludeDrafts?: boolean;
  isHiddenLink?: (url: string, fromId: string) => boolean;
  acl?: AclView | null;
}

export interface GraphHeatOptions extends GraphModeVisibilityOptions {
  /** Optional SQL `IN (...)` list of allowed event kinds (used by PublicReadService). */
  allowedEventKindsSql?: string;
}

interface LiveMeta {
  id: string;
  title?: string;
  type: string;
  status: ConceptStatus;
}

const LAST_NIGHT_ACTION_ORDER: Record<GraphLastNightNodeAction, number> = {
  added: 0,
  updated: 1,
  archived: 2,
  salience_up: 3,
  salience_down: 4,
};

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  return Math.min(Math.max(Math.trunc(value ?? fallback), min), max);
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function round3(n: number): number {
  return Number(n.toFixed(3));
}

/** Computes a clean relative Markdown `.md` link path from `fromId` to `toId`. */
export function relativeConceptLink(fromId: string, toId: string): string {
  const fromDir = fromId.split("/").slice(0, -1);
  const toParts = toId.split("/");
  const toDir = toParts.slice(0, -1);
  const toLeaf = toParts[toParts.length - 1] ?? toId;

  let common = 0;
  while (common < fromDir.length && common < toDir.length && fromDir[common] === toDir[common]) {
    common++;
  }
  const ups = fromDir.length - common;
  const rest = [...toDir.slice(common), `${toLeaf}.md`];
  if (ups === 0) {
    return `./${rest.join("/")}`;
  }
  return `${"../".repeat(ups)}${rest.join("/")}`;
}

function sanitizeLinkLabel(raw: string, fallback: string): string {
  const clean = raw
    .replace(/[\r\n[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean === "" ? fallback : clean;
}

async function loadConceptsByIds(
  storage: Storage,
  ids: readonly string[],
): Promise<Map<string, LiveMeta>> {
  const map = new Map<string, LiveMeta>();
  for (let i = 0; i < ids.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = await storage.all<{
      id: string;
      title: string | null;
      type: string;
      status: ConceptStatus;
    }>(`SELECT id, title, type, status FROM concepts WHERE id IN (${placeholders})`, [...chunk]);
    for (const row of rows) {
      const meta: LiveMeta = { id: row.id, type: row.type, status: row.status };
      if (row.title !== null) meta.title = row.title;
      map.set(row.id, meta);
    }
  }
  return map;
}

/**
 * Mode 1: Last night's sleep (`GET /api/v1/graph/last-night`).
 * Returns concepts and link/salience deltas from the latest committed non-reverted sleep
 * (or a specific `sleep_id`), strictly filtered by caller ACL and draft visibility.
 */
export async function queryGraphLastNight(
  storage: Storage,
  query: GraphLastNightQuery = {},
  options: GraphModeVisibilityOptions = {},
): Promise<GraphLastNightResult> {
  const excludeDrafts = options.excludeDrafts ?? false;
  const isHiddenLink = options.isHiddenLink;
  const acl = hasReadRestrictions(options.acl) ? options.acl : null;
  const includeArchived = query.include_archived ?? false;
  const limit = clampInt(query.limit, DEFAULT_LAST_NIGHT_LIMIT, 1, MAX_LAST_NIGHT_LIMIT);

  const sleepRow =
    query.sleep_id !== undefined
      ? await storage.get<{
          id: number;
          change_id: number;
          started_at: string;
          ended_at: string | null;
          report_id: string | null;
        }>(
          `SELECT s.id, s.change_id, s.started_at, s.ended_at, s.report_id
           FROM sleeps s
           WHERE s.id = ?
             AND s.state = 'committed'
             AND s.change_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM changes r WHERE r.reverts = s.change_id)`,
          [query.sleep_id],
        )
      : await storage.get<{
          id: number;
          change_id: number;
          started_at: string;
          ended_at: string | null;
          report_id: string | null;
        }>(
          `SELECT s.id, s.change_id, s.started_at, s.ended_at, s.report_id
           FROM sleeps s
           WHERE s.state = 'committed'
             AND s.change_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM changes r WHERE r.reverts = s.change_id)
           ORDER BY s.id DESC
           LIMIT 1`,
        );

  if (!sleepRow) {
    if (query.sleep_id !== undefined) {
      throw new LoredeskError("NOT_FOUND", `Committed sleep ${query.sleep_id} not found`, {
        sleep_id: query.sleep_id,
      });
    }
    return {
      sleep: null,
      nodes: [],
      edges: [],
      truncated: false,
      total_nodes: 0,
      summary: {
        added: 0,
        updated: 0,
        archived: 0,
        salience_up: 0,
        salience_down: 0,
        links_changed: 0,
      },
    };
  }

  const [revRows, metaRows, visibility, fallbacks] = await Promise.all([
    storage.all<{ concept_id: string; version: number; snapshot: string | null }>(
      `SELECT concept_id, version, snapshot
       FROM concept_revisions
       WHERE change_id = ?
       ORDER BY concept_id ASC, version DESC`,
      [sleepRow.change_id],
    ),
    storage.all<{
      id: number;
      kind: "link" | "salience" | "section";
      src: string;
      dst: string;
      before_weight: number | null;
      before_kind: string | null;
      after_weight: number | null;
      after_kind: string | null;
      before_salience: number | null;
      after_salience: number | null;
    }>(
      `SELECT id, kind, src, dst, before_weight, before_kind, after_weight, after_kind, before_salience, after_salience
       FROM change_meta
       WHERE change_id = ?
       ORDER BY id ASC`,
      [sleepRow.change_id],
    ),
    acl ? loadCurrentAclVisibility(storage, acl) : Promise.resolve(undefined),
    excludeDrafts ? fallbackPublicConcepts(storage) : Promise.resolve([]),
  ]);

  const fallbackById = new Map<string, LiveMeta>();
  for (const fb of fallbacks) {
    if (acl && !canReadConceptState(acl, fb.id, fb.state)) continue;
    const meta: LiveMeta = { id: fb.id, type: fb.state.type, status: fb.state.status };
    if (fb.state.title !== undefined) meta.title = fb.state.title;
    fallbackById.set(fb.id, meta);
  }

  // Aggregate revisions per concept_id (keep highest version in this change).
  const revByConcept = new Map<
    string,
    {
      version: number;
      meta: ReturnType<typeof decodeMeta>;
      action: "added" | "updated" | "archived";
    }
  >();
  const referencedIds = new Set<string>();
  if (sleepRow.report_id !== null) referencedIds.add(sleepRow.report_id);

  for (const row of revRows) {
    if (row.snapshot === null || revByConcept.has(row.concept_id)) continue;
    const meta = decodeMeta(row.snapshot);
    const action: "added" | "updated" | "archived" =
      row.version === 1 ? "added" : meta.status === "archived" ? "archived" : "updated";
    revByConcept.set(row.concept_id, { version: row.version, meta, action });
    referencedIds.add(row.concept_id);
  }

  // Aggregate salience and link metadata per target across change_meta rows.
  const salienceByConcept = new Map<string, { before: number; after: number }>();
  const linkByPair = new Map<
    string,
    {
      source: string;
      target: string;
      before_weight: number | null;
      after_weight: number | null;
      before_kind: string | null;
      after_kind: string | null;
    }
  >();

  for (const row of metaRows) {
    if (row.kind === "salience") {
      const before = row.before_salience ?? DEFAULT_SALIENCE;
      const after = row.after_salience ?? DEFAULT_SALIENCE;
      const existing = salienceByConcept.get(row.src);
      if (existing) {
        existing.after = after;
      } else {
        salienceByConcept.set(row.src, { before, after });
      }
      referencedIds.add(row.src);
    } else if (row.kind === "link" && row.src !== row.dst) {
      const key = `${row.src}\0${row.dst}`;
      const existing = linkByPair.get(key);
      if (existing) {
        existing.after_weight = row.after_weight;
        existing.after_kind = row.after_kind;
      } else {
        linkByPair.set(key, {
          source: row.src,
          target: row.dst,
          before_weight: row.before_weight,
          after_weight: row.after_weight,
          before_kind: row.before_kind,
          after_kind: row.after_kind,
        });
      }
      referencedIds.add(row.src);
      referencedIds.add(row.dst);
    }
  }

  const liveById = await loadConceptsByIds(storage, [...referencedIds]);

  // Resolves current caller-visible concept metadata (handles ACL + excludeDrafts fallback).
  const resolveVisibleCurrent = (id: string, allowArchivedOverride: boolean): LiveMeta | null => {
    const live = liveById.get(id);
    if (!live) return null;
    if (excludeDrafts && live.status === "draft") {
      const fb = fallbackById.get(id);
      if (!fb) return null;
      if (!includeArchived && !allowArchivedOverride && fb.status === "archived") return null;
      return fb;
    }
    if (visibility && !visibility.canReadId(id)) return null;
    if (!includeArchived && !allowArchivedOverride && live.status === "archived") return null;
    return live;
  };

  // Build visible changed nodes map keyed by concept id.
  const nodeMap = new Map<string, GraphLastNightNode>();
  const summary: GraphLastNightSummary = {
    added: 0,
    updated: 0,
    archived: 0,
    salience_up: 0,
    salience_down: 0,
    links_changed: 0,
  };

  for (const [id, rev] of revByConcept) {
    if (excludeDrafts && rev.meta.status === "draft") continue;
    if (acl && !canReadConceptState(acl, id, rev.meta)) continue;
    // If live concept still exists, verify current ACL visibility as well (e.g. D3 project change).
    const live = liveById.get(id);
    if (live && visibility && !visibility.canReadId(id)) continue;
    if (excludeDrafts && live && live.status === "draft" && !fallbackById.has(id)) continue;
    // Concepts archived *by* this sleep are always shown as action="archived";
    // concepts that were updated during sleep and later archived obey include_archived.
    if (!includeArchived && rev.action !== "archived" && live?.status === "archived") continue;

    const node: GraphLastNightNode = {
      id,
      type: rev.meta.type,
      folder: folderOf(id),
      status: rev.meta.status,
      action: rev.action,
      version: rev.version,
    };
    if (rev.meta.title !== undefined) node.title = rev.meta.title;
    nodeMap.set(id, node);
    summary[rev.action] += 1;
  }

  for (const [id, sal] of salienceByConcept) {
    const delta = round4(sal.after - sal.before);
    if (delta === 0) continue;
    const existing = nodeMap.get(id);
    if (existing) {
      existing.before_salience = sal.before;
      existing.after_salience = sal.after;
      existing.salience_delta = delta;
      if (delta > 0) summary.salience_up += 1;
      else summary.salience_down += 1;
      continue;
    }
    const visible = resolveVisibleCurrent(id, false);
    if (!visible) continue;
    const action: GraphLastNightNodeAction = delta > 0 ? "salience_up" : "salience_down";
    const node: GraphLastNightNode = {
      id,
      type: visible.type,
      folder: folderOf(id),
      status: visible.status,
      action,
      before_salience: sal.before,
      after_salience: sal.after,
      salience_delta: delta,
    };
    if (visible.title !== undefined) node.title = visible.title;
    nodeMap.set(id, node);
    if (delta > 0) summary.salience_up += 1;
    else summary.salience_down += 1;
  }

  // Filter changed edges: both endpoints must be caller-visible.
  const isEdgeEndpointVisible = (id: string): boolean => {
    if (nodeMap.has(id)) return true;
    return resolveVisibleCurrent(id, false) !== null;
  };

  const edges: GraphLastNightEdge[] = [];
  for (const link of linkByPair.values()) {
    if (!isEdgeEndpointVisible(link.source) || !isEdgeEndpointVisible(link.target)) continue;
    if (isHiddenLink?.(`/${link.target}`, link.source)) continue;
    if (isHiddenLink?.(`/${link.source}`, link.target)) continue;

    let action: GraphLastNightEdgeAction | undefined;
    if (
      link.before_weight === null &&
      link.before_kind === null &&
      (link.after_weight !== null || link.after_kind !== null)
    ) {
      action = "added";
    } else {
      const beforeW = link.before_weight ?? DEFAULT_EDGE_WEIGHT;
      const afterW = link.after_weight ?? DEFAULT_EDGE_WEIGHT;
      if (afterW > beforeW) action = "strengthened";
      else if (afterW < beforeW) action = "weakened";
      else if ((link.before_kind ?? null) !== (link.after_kind ?? null)) action = "retyped";
    }
    if (!action) continue;

    edges.push({
      source: link.source,
      target: link.target,
      action,
      before_weight: link.before_weight,
      after_weight: link.after_weight,
      before_kind: link.before_kind,
      after_kind: link.after_kind,
    });
  }
  edges.sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target));
  summary.links_changed = edges.length;

  const sortedNodes = [...nodeMap.values()].sort(
    (a, b) =>
      LAST_NIGHT_ACTION_ORDER[a.action] - LAST_NIGHT_ACTION_ORDER[b.action] ||
      a.id.localeCompare(b.id),
  );
  const totalNodes = sortedNodes.length;
  const truncated = totalNodes > limit;
  const nodes = truncated ? sortedNodes.slice(0, limit) : sortedNodes;

  // Report id is only included when present and readable by caller (and non-draft in public-read).
  const sleepMeta: GraphLastNightSleep = {
    id: sleepRow.id,
    change_id: formatChangeId(sleepRow.change_id),
    started_at: sleepRow.started_at,
    ended_at: sleepRow.ended_at,
  };
  if (sleepRow.report_id !== null) {
    const reportVisible = resolveVisibleCurrent(sleepRow.report_id, true);
    if (reportVisible !== null) {
      sleepMeta.report_id = sleepRow.report_id;
    }
  }

  return {
    sleep: sleepMeta,
    nodes,
    edges,
    truncated,
    total_nodes: totalNodes,
    summary,
  };
}

interface HealthRawNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  reads: number;
}

function normalizeForDuplicate(raw: string): string {
  return foldDiacritics(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function extractDupTokens(normTitle: string, leafSlug: string): Set<string> {
  const tokens = new Set<string>();
  if (normTitle !== "") {
    for (const word of normTitle.split(" ")) {
      if (word.length >= DUP_MIN_TOKEN_LEN) tokens.add(word);
    }
  }
  for (const part of leafSlug.split(/[-_]+/)) {
    if (part.length >= DUP_MIN_TOKEN_LEN) tokens.add(part);
  }
  return tokens;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const tok of small) {
    if (large.has(tok)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function pushBucket(map: Map<string, number[]>, key: string, idx: number): void {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(idx);
}

/**
 * Mode 2 (read): Health mode (`GET /api/v1/graph/health`).
 * Detects orphans, small disconnected islands (BFS in O(V+E)), and likely duplicates
 * (O(N) inverted-index blocking with bounded buckets and candidate partners).
 */
export async function queryGraphHealth(
  storage: Storage,
  query: GraphHealthQuery = {},
  options: GraphModeVisibilityOptions = {},
): Promise<GraphHealthResult> {
  const excludeDrafts = options.excludeDrafts ?? false;
  const isHiddenLink = options.isHiddenLink;
  const acl = hasReadRestrictions(options.acl) ? options.acl : null;
  const includeArchived = query.include_archived ?? false;
  const limit = clampInt(query.limit, DEFAULT_HEALTH_LIMIT, 1, MAX_HEALTH_LIMIT);
  const islandMaxSize = clampInt(
    query.island_max_size,
    DEFAULT_ISLAND_MAX_SIZE,
    MIN_ISLAND_MAX_SIZE,
    MAX_ISLAND_MAX_SIZE,
  );

  const folderFilter =
    query.folders !== undefined && query.folders.length > 0 ? new Set(query.folders) : undefined;
  const typeFilter =
    query.types !== undefined && query.types.length > 0 ? new Set(query.types) : undefined;

  const visibility = acl ? await loadCurrentAclVisibility(storage, acl) : undefined;

  const clauses: string[] = [];
  if (!includeArchived) clauses.push("c.status <> 'archived'");
  if (excludeDrafts) clauses.push("c.status <> 'draft'");
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const conceptRows = await storage.all<{
    id: string;
    title: string | null;
    type: string;
    status: ConceptStatus;
    reads: number | null;
  }>(
    `SELECT c.id, c.title, c.type, c.status, s.reads
     FROM concepts c
     LEFT JOIN concept_stats s ON s.concept_id = c.id
     ${where}
     ORDER BY c.id ASC`,
  );

  const nodes: HealthRawNode[] = [];
  for (const row of conceptRows) {
    if (visibility && !visibility.canReadId(row.id)) continue;
    const folder = folderOf(row.id);
    if (folderFilter && !folderFilter.has(folder)) continue;
    if (typeFilter && !typeFilter.has(row.type)) continue;
    const node: HealthRawNode = {
      id: row.id,
      type: row.type,
      folder,
      status: row.status,
      reads: row.reads ?? 0,
    };
    if (row.title !== null) node.title = row.title;
    nodes.push(node);
  }

  const fallbackIds = new Set<string>();
  const fallbackLinks: Array<{ src: string; dst: string }> = [];

  if (excludeDrafts) {
    const fallbacks = await fallbackPublicConcepts(storage);
    if (fallbacks.length > 0) {
      const statsRows = await storage.all<{ concept_id: string; reads: number }>(
        "SELECT concept_id, reads FROM concept_stats",
      );
      const readsById = new Map(statsRows.map((r) => [r.concept_id, r.reads]));
      for (const fb of fallbacks) {
        if (!includeArchived && fb.state.status === "archived") continue;
        if (acl && !canReadConceptState(acl, fb.id, fb.state)) continue;
        const folder = folderOf(fb.id);
        if (folderFilter && !folderFilter.has(folder)) continue;
        if (typeFilter && !typeFilter.has(fb.state.type)) continue;
        fallbackIds.add(fb.id);
        const node: HealthRawNode = {
          id: fb.id,
          type: fb.state.type,
          folder,
          status: fb.state.status,
          reads: readsById.get(fb.id) ?? 0,
        };
        if (fb.state.title !== undefined) node.title = fb.state.title;
        nodes.push(node);

        if (isHiddenLink) {
          for (const link of extractLinksWithUrls(fb.state.body, fb.id)) {
            if (isHiddenLink(link.url, fb.id)) continue;
            if (link.dst !== fb.id) fallbackLinks.push({ src: fb.id, dst: link.dst });
          }
        } else {
          for (const link of extractLinks(fb.state.body, fb.id)) {
            if (link.dst !== fb.id) fallbackLinks.push({ src: fb.id, dst: link.dst });
          }
        }
      }
      if (fallbackIds.size > 0) {
        nodes.sort((a, b) => a.id.localeCompare(b.id));
      }
    }
  }

  const nodeById = new Map<string, HealthRawNode>();
  const neighbors = new Map<string, Set<string>>();
  for (const node of nodes) {
    nodeById.set(node.id, node);
  }

  const addUndirected = (a: string, b: string): void => {
    if (a === b) return;
    if (!nodeById.has(a) || !nodeById.has(b)) return;
    let setA = neighbors.get(a);
    if (!setA) {
      setA = new Set();
      neighbors.set(a, setA);
    }
    setA.add(b);
    let setB = neighbors.get(b);
    if (!setB) {
      setB = new Set();
      neighbors.set(b, setB);
    }
    setB.add(a);
  };

  for (const link of fallbackLinks) {
    addUndirected(link.src, link.dst);
  }

  const linkRows = await storage.all<{ src: string; dst: string }>("SELECT src, dst FROM links");
  for (const row of linkRows) {
    if (row.src === row.dst) continue;
    if (fallbackIds.has(row.src)) continue;
    if (!nodeById.has(row.src) || !nodeById.has(row.dst)) continue;
    if (isHiddenLink?.(`/${row.dst}`, row.src)) continue;
    addUndirected(row.src, row.dst);
  }

  // 1. Orphans (degree === 0)
  const allOrphans: GraphHealthOrphan[] = [];
  for (const node of nodes) {
    const deg = neighbors.get(node.id)?.size ?? 0;
    if (deg === 0) {
      const orphan: GraphHealthOrphan = {
        id: node.id,
        type: node.type,
        folder: node.folder,
        status: node.status,
        reads: node.reads,
      };
      if (node.title !== undefined) orphan.title = node.title;
      allOrphans.push(orphan);
    }
  }
  allOrphans.sort((a, b) => b.reads - a.reads || a.id.localeCompare(b.id));
  const orphanCount = allOrphans.length;
  const orphans = allOrphans.slice(0, limit);

  // 2. Islands (connected components of size 2..islandMaxSize via O(V+E) BFS)
  const visited = new Set<string>();
  const allIslands: GraphHealthIsland[] = [];
  let islandNodeCount = 0;

  for (const node of nodes) {
    if (visited.has(node.id)) continue;
    const adj = neighbors.get(node.id);
    if (!adj || adj.size === 0) {
      visited.add(node.id);
      continue;
    }
    const queue: string[] = [node.id];
    visited.add(node.id);
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++];
      if (cur === undefined) break;
      const nexts = neighbors.get(cur);
      if (!nexts) continue;
      for (const next of nexts) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    if (queue.length >= 2 && queue.length <= islandMaxSize) {
      queue.sort((a, b) => a.localeCompare(b));
      const islandNodes: GraphHealthIslandNode[] = [];
      for (const id of queue) {
        const n = nodeById.get(id);
        if (!n) continue;
        const item: GraphHealthIslandNode = {
          id: n.id,
          type: n.type,
          folder: n.folder,
          status: n.status,
        };
        if (n.title !== undefined) item.title = n.title;
        islandNodes.push(item);
      }
      const first = islandNodes[0];
      if (first) {
        islandNodeCount += islandNodes.length;
        allIslands.push({
          id: first.id,
          size: islandNodes.length,
          nodes: islandNodes,
        });
      }
    }
  }
  allIslands.sort((a, b) => a.size - b.size || a.id.localeCompare(b.id));
  const islandCount = allIslands.length;
  const islands = allIslands.slice(0, limit);

  // 3. Duplicates via O(N) inverted-index blocking (normalized title, leaf slug, word tokens)
  const normTitles: string[] = new Array(nodes.length);
  const leafSlugs: string[] = new Array(nodes.length);
  const tokenSets: Set<string>[] = new Array(nodes.length);

  const titleBuckets = new Map<string, number[]>();
  const slugBuckets = new Map<string, number[]>();
  const tokenBuckets = new Map<string, number[]>();

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!node) continue;
    const normTitle = node.title !== undefined ? normalizeForDuplicate(node.title) : "";
    const slash = node.id.lastIndexOf("/");
    const leafSlug = (slash === -1 ? node.id : node.id.slice(slash + 1)).toLowerCase();
    const tokens = extractDupTokens(normTitle, leafSlug);

    normTitles[i] = normTitle;
    leafSlugs[i] = leafSlug;
    tokenSets[i] = tokens;

    if (normTitle.length >= 2) pushBucket(titleBuckets, normTitle, i);
    if (leafSlug.length >= DUP_MIN_TOKEN_LEN) pushBucket(slugBuckets, leafSlug, i);
    for (const tok of tokens) {
      pushBucket(tokenBuckets, tok, i);
    }
  }

  const allDuplicates: GraphHealthDuplicate[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const nodeI = nodes[i];
    if (!nodeI) continue;
    const normTitleI = normTitles[i] ?? "";
    const slugI = leafSlugs[i] ?? "";
    const tokensI = tokenSets[i];
    if (!tokensI) continue;

    const partners = new Set<number>();
    const addFromBucket = (bucket: number[] | undefined): void => {
      if (!bucket || bucket.length <= 1 || bucket.length > DUP_MAX_BUCKET_SIZE) return;
      for (const j of bucket) {
        if (j <= i) continue;
        partners.add(j);
        if (partners.size >= DUP_MAX_CANDIDATES_PER_NODE) return;
      }
    };

    if (normTitleI.length >= 2) addFromBucket(titleBuckets.get(normTitleI));
    if (partners.size < DUP_MAX_CANDIDATES_PER_NODE && slugI.length >= DUP_MIN_TOKEN_LEN) {
      addFromBucket(slugBuckets.get(slugI));
    }
    if (partners.size < DUP_MAX_CANDIDATES_PER_NODE) {
      for (const tok of tokensI) {
        addFromBucket(tokenBuckets.get(tok));
        if (partners.size >= DUP_MAX_CANDIDATES_PER_NODE) break;
      }
    }

    for (const j of partners) {
      const nodeJ = nodes[j];
      const tokensJ = tokenSets[j];
      if (!nodeJ || !tokensJ) continue;
      const normTitleJ = normTitles[j] ?? "";
      const slugJ = leafSlugs[j] ?? "";

      let similarity: number;
      let reason: GraphHealthDuplicateReason;

      if (normTitleI.length >= 2 && normTitleI === normTitleJ) {
        similarity = 1;
        reason = "same_title";
      } else if (slugI.length >= DUP_MIN_TOKEN_LEN && slugI === slugJ) {
        const jacc = jaccardSimilarity(tokensI, tokensJ);
        similarity = round3(0.9 + 0.1 * jacc);
        reason = "same_slug";
      } else {
        const jacc = jaccardSimilarity(tokensI, tokensJ);
        if (jacc < DUP_MIN_SIMILARITY) continue;
        similarity = round3(jacc);
        reason = "similar_title";
      }

      const dup: GraphHealthDuplicate = {
        a: nodeI.id,
        b: nodeJ.id,
        similarity,
        reason,
      };
      if (nodeI.title !== undefined) dup.a_title = nodeI.title;
      if (nodeJ.title !== undefined) dup.b_title = nodeJ.title;
      allDuplicates.push(dup);
    }
  }

  allDuplicates.sort(
    (a, b) => b.similarity - a.similarity || a.a.localeCompare(b.a) || a.b.localeCompare(b.b),
  );
  const duplicateCount = allDuplicates.length;
  const duplicates = allDuplicates.slice(0, limit);

  return {
    orphans,
    islands,
    duplicates,
    summary: {
      total_nodes: nodes.length,
      orphan_count: orphanCount,
      island_count: islandCount,
      island_node_count: islandNodeCount,
      duplicate_count: duplicateCount,
    },
  };
}

async function loadConceptForFix(
  storage: Storage,
  id: string,
  acl: AclView | null,
  requireWrite: boolean,
): Promise<{ row: ConceptRow; state: ConceptState }> {
  validateConceptId(id);

  if (acl !== null) {
    const prefixAccess = acl.accessFor(id);
    if (prefixAccess === "none") {
      throw new LoredeskError("NOT_FOUND", `Concept '${id}' does not exist`, { id });
    }
    if (requireWrite && prefixAccess === "read") {
      throw new LoredeskError("FORBIDDEN", `Write access denied for '${id}'`, { id });
    }
    const effective = await effectiveLiveConceptAccess(storage, acl, id);
    if (effective === "none") {
      throw new LoredeskError("NOT_FOUND", `Concept '${id}' does not exist`, { id });
    }
    if (requireWrite && effective === "read") {
      throw new LoredeskError("FORBIDDEN", `Write access denied for '${id}'`, { id });
    }
  }

  const row = await storage.get<ConceptRow>("SELECT * FROM concepts WHERE id = ?", [id]);
  if (!row) {
    throw new LoredeskError("NOT_FOUND", `Concept '${id}' does not exist`, { id });
  }
  return { row, state: stateFromRow(row) };
}

function buildUpdateWriteInput(
  id: string,
  row: ConceptRow,
  state: ConceptState,
  overrides: Partial<Pick<WriteInput, "body" | "tags" | "status" | "log">>,
): WriteInput {
  const input: WriteInput = {
    id,
    type: state.type,
    body: overrides.body ?? state.body,
    tags: overrides.tags ?? state.tags,
    extra: state.extra,
    status: overrides.status ?? state.status,
    expected_version: row.version,
  };
  if (state.title !== undefined) input.title = state.title;
  if (state.description !== undefined) input.description = state.description;
  if (state.resource !== undefined) input.resource = state.resource;
  if (overrides.log !== undefined) input.log = overrides.log;
  return input;
}

/**
 * Mode 2 (fix): Health fix mutations (`POST /api/v1/graph/health/fix`).
 * All writes flow through `ChangeService.write` (Golden Rule 2) and never hard-delete (Golden Rule 8).
 */
export async function applyGraphHealthFix(
  storage: Storage,
  changes: ChangeService,
  actor: string,
  input: GraphHealthFixInput,
  options: { acl?: AclView | null } = {},
): Promise<GraphHealthFixResult> {
  const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;
  const readAcl = hasReadRestrictions(options.acl) ? options.acl : null;

  if (input.action === "link") {
    validateConceptId(input.source);
    validateConceptId(input.target);
    if (input.source === input.target) {
      throw new LoredeskError("INVALID_INPUT", "Source and target concepts must be different", {
        source: input.source,
        target: input.target,
      });
    }

    const src = await loadConceptForFix(storage, input.source, writeAcl ?? readAcl, true);
    const dst = await loadConceptForFix(storage, input.target, readAcl, false);

    const existingLinks = extractLinks(src.state.body, input.source);
    if (existingLinks.some((link) => link.dst === input.target)) {
      const rev = await storage.get<{ change_id: number }>(
        "SELECT change_id FROM concept_revisions WHERE concept_id = ? AND version = ?",
        [input.source, src.row.version],
      );
      return {
        action: "link",
        change_id: formatChangeId(rev?.change_id ?? 0),
        source: input.source,
        target: input.target,
        already_linked: true,
      };
    }

    const rel = relativeConceptLink(input.source, input.target);
    const label = sanitizeLinkLabel(input.label ?? dst.state.title ?? input.target, input.target);
    const trimmedBody = src.state.body.replace(/\s+$/, "");
    const nextBody =
      trimmedBody === ""
        ? `See also: [${label}](${rel})`
        : `${trimmedBody}\n\nSee also: [${label}](${rel})`;

    const res = await changes.write(
      actor,
      buildUpdateWriteInput(input.source, src.row, src.state, {
        body: nextBody,
        log: input.message ?? `Link ${input.source} to ${input.target}`,
      }),
      { acl: options.acl ?? null },
    );
    return {
      action: "link",
      change_id: res.change,
      source: input.source,
      target: input.target,
      already_linked: false,
    };
  }

  if (input.action === "archive") {
    const doc = await loadConceptForFix(storage, input.id, writeAcl ?? readAcl, true);
    const res = await changes.write(
      actor,
      buildUpdateWriteInput(input.id, doc.row, doc.state, {
        status: "archived",
        log: input.message ?? `Archive ${input.id}`,
      }),
      { acl: options.acl ?? null },
    );
    return {
      action: "archive",
      change_id: res.change,
      id: input.id,
    };
  }

  // action === "merge_duplicate"
  validateConceptId(input.keep);
  validateConceptId(input.archive);
  if (input.keep === input.archive) {
    throw new LoredeskError("INVALID_INPUT", "'keep' and 'archive' concepts must be different", {
      keep: input.keep,
      archive: input.archive,
    });
  }

  const keepDoc = await loadConceptForFix(storage, input.keep, writeAcl ?? readAcl, true);
  const archiveDoc = await loadConceptForFix(storage, input.archive, writeAcl ?? readAcl, true);

  const mergedTags = [...new Set([...keepDoc.state.tags, ...archiveDoc.state.tags])];
  let keepChangeId: string | undefined;
  if (mergedTags.length > keepDoc.state.tags.length) {
    const keepRes = await changes.write(
      actor,
      buildUpdateWriteInput(input.keep, keepDoc.row, keepDoc.state, {
        tags: mergedTags,
        log: input.message ?? `Merge tags from ${input.archive}`,
      }),
      { acl: options.acl ?? null },
    );
    keepChangeId = keepRes.change;
  }

  const archiveHasLink = extractLinks(archiveDoc.state.body, input.archive).some(
    (link) => link.dst === input.keep,
  );
  const relToKeep = relativeConceptLink(input.archive, input.keep);
  const keepLabel = sanitizeLinkLabel(keepDoc.state.title ?? input.keep, input.keep);
  const trimmedArchiveBody = archiveDoc.state.body.replace(/\s+$/, "");
  const nextArchiveBody = archiveHasLink
    ? archiveDoc.state.body
    : trimmedArchiveBody === ""
      ? `Merged into [${keepLabel}](${relToKeep}).`
      : `${trimmedArchiveBody}\n\nMerged into [${keepLabel}](${relToKeep}).`;

  const archiveRes = await changes.write(
    actor,
    buildUpdateWriteInput(input.archive, archiveDoc.row, archiveDoc.state, {
      body: nextArchiveBody,
      status: "archived",
      log: input.message ?? `Merged duplicate into ${input.keep}`,
    }),
    { acl: options.acl ?? null },
  );

  const out: GraphHealthFixResult = {
    action: "merge_duplicate",
    keep: input.keep,
    archive: input.archive,
    archive_change_id: archiveRes.change,
  };
  if (keepChangeId !== undefined) out.keep_change_id = keepChangeId;
  return out;
}

function matchRuleForId(
  rulesByLongestPrefix: readonly AclRule[],
  conceptId: string,
): { access: AclAccess; matched_prefix: string | null } {
  for (const rule of rulesByLongestPrefix) {
    if (matchesAclPrefix(conceptId, rule.prefix)) {
      return { access: rule.access, matched_prefix: rule.prefix };
    }
  }
  return { access: "write", matched_prefix: null };
}

/**
 * Mode 3: Agent view through ACL (`GET /api/v1/graph/agent-view`).
 * - `agent:*` callers may only inspect themselves (other actor -> 403 FORBIDDEN) and never see `'none'` nodes.
 * - `human:*` callers may inspect any registered actor or `'agent:anonymous'` (unknown -> 404 NOT_FOUND).
 * - Anonymous callers are denied at the route layer with 403 PUBLIC_READ_ONLY.
 */
export async function queryGraphAgentView(
  storage: Storage,
  caller: string,
  query: GraphAgentViewQuery = {},
  options: { callerAcl?: AclView | null } = {},
): Promise<GraphAgentViewResult> {
  const callerRef = parseActorId(caller);
  const includeArchived = query.include_archived ?? false;
  const limit = clampInt(query.limit, DEFAULT_GRAPH_LIMIT, 1, MAX_GRAPH_LIMIT);

  let targetActor: string;
  if (callerRef.kind === "agent") {
    if (query.actor !== undefined && query.actor !== caller) {
      throw new LoredeskError("FORBIDDEN", "Agent actors may only inspect their own graph view");
    }
    targetActor = caller;
  } else {
    targetActor = query.actor ?? caller;
    const targetRef = parseActorId(targetActor);
    targetActor = targetRef.id;
    if (targetActor !== caller && targetActor !== ANONYMOUS_ACL_ACTOR) {
      const existing = await storage.get<{ id: string }>("SELECT id FROM actors WHERE id = ?", [
        targetActor,
      ]);
      if (!existing) {
        throw new LoredeskError("NOT_FOUND", `Actor '${targetActor}' not found`, {
          actor: targetActor,
        });
      }
    }
  }

  const callerAcl = hasReadRestrictions(options.callerAcl) ? options.callerAcl : null;
  const folderFilter =
    query.folders !== undefined && query.folders.length > 0 ? new Set(query.folders) : undefined;
  const typeFilter =
    query.types !== undefined && query.types.length > 0 ? new Set(query.types) : undefined;

  const where = includeArchived ? "" : "WHERE c.status <> 'archived'";
  const [rules, callerVisibility, conceptRows, taskProjectRows] = await Promise.all([
    storage.all<AclRule>(
      "SELECT actor, prefix, access FROM acl WHERE actor = ? ORDER BY prefix ASC",
      [targetActor],
    ),
    callerAcl ? loadCurrentAclVisibility(storage, callerAcl) : Promise.resolve(undefined),
    storage.all<{
      id: string;
      title: string | null;
      type: string;
      status: ConceptStatus;
    }>(`SELECT c.id, c.title, c.type, c.status FROM concepts c ${where} ORDER BY c.id ASC`),
    storage.all<{ concept_id: string; project_id: string }>(
      "SELECT concept_id, project_id FROM tasks WHERE project_id IS NOT NULL",
    ),
  ]);

  const projectByTaskId = new Map<string, string>();
  for (const row of taskProjectRows) {
    projectByTaskId.set(row.concept_id, row.project_id);
  }

  const normalizedRules: AclRule[] = rules.map((r) => ({
    actor: r.actor,
    prefix: r.prefix,
    access: r.access,
  }));
  const byLongestPrefix = [...normalizedRules].sort((a, b) => b.prefix.length - a.prefix.length);
  const isAnonymousTarget = targetActor === ANONYMOUS_ACL_ACTOR;

  const annotated: GraphAgentViewNode[] = [];
  let writeCount = 0;
  let readCount = 0;
  let noneCount = 0;

  for (const row of conceptRows) {
    if (callerVisibility && !callerVisibility.canReadId(row.id)) continue;
    const folder = folderOf(row.id);
    if (folderFilter && !folderFilter.has(folder)) continue;
    if (typeFilter && !typeFilter.has(row.type)) continue;

    let match = matchRuleForId(byLongestPrefix, row.id);
    const projectId = projectByTaskId.get(row.id);
    if (projectId !== undefined) {
      const projMatch = matchRuleForId(byLongestPrefix, projectId);
      if (aclAccessRank(projMatch.access) < aclAccessRank(match.access)) {
        match = projMatch;
      }
    }

    let access: AclAccess = match.access;
    let matchedPrefix: string | null = match.matched_prefix;

    if (isAnonymousTarget) {
      if (row.status === "draft") {
        access = "none";
        if (match.access !== "none") {
          matchedPrefix = null;
        }
      } else if (access === "write") {
        access = "read";
      }
    }

    // Agents inspecting their own view never see concepts hidden from them.
    if (callerRef.kind === "agent" && access === "none") continue;

    if (access === "write") writeCount += 1;
    else if (access === "read") readCount += 1;
    else noneCount += 1;

    const node: GraphAgentViewNode = {
      id: row.id,
      type: row.type,
      folder,
      status: row.status,
      access,
      matched_prefix: matchedPrefix,
    };
    if (row.title !== null) node.title = row.title;
    annotated.push(node);
  }

  const totalNodes = annotated.length;
  const truncated = totalNodes > limit;
  const keptNodes = truncated ? annotated.slice(0, limit) : annotated;

  return {
    actor: targetActor,
    rules: normalizedRules,
    nodes: keptNodes,
    summary: {
      total_nodes: totalNodes,
      write_count: writeCount,
      read_count: readCount,
      none_count: noneCount,
    },
    truncated,
  };
}

function computeWindowSince(nowIso: string, window: GraphHeatWindow): string | undefined {
  if (window === "all") return undefined;
  const days = window === "7d" ? 7 : window === "90d" ? 90 : 30;
  const nowMs = Date.parse(nowIso);
  return new Date(nowMs - days * DAY_MS).toISOString();
}

/**
 * Mode 4: Usage heat (`GET /api/v1/graph/heat`).
 * Combines recency-weighted reads, windowed events, and task citations into a normalized 0..1 heat score
 * computed strictly over caller-visible nodes.
 */
export async function queryGraphHeat(
  storage: Storage,
  clock: Clock,
  query: GraphHeatQuery = {},
  options: GraphHeatOptions = {},
): Promise<GraphHeatResult> {
  const window: GraphHeatWindow = query.window ?? DEFAULT_HEAT_WINDOW;
  const since = computeWindowSince(clock.now(), window);
  const excludeDrafts = options.excludeDrafts ?? false;
  const acl = hasReadRestrictions(options.acl) ? options.acl : null;
  const includeArchived = query.include_archived ?? false;
  const limit = clampInt(query.limit, DEFAULT_GRAPH_LIMIT, 1, MAX_GRAPH_LIMIT);

  const folderFilter =
    query.folders !== undefined && query.folders.length > 0 ? new Set(query.folders) : undefined;
  const typeFilter =
    query.types !== undefined && query.types.length > 0 ? new Set(query.types) : undefined;

  const conceptClauses: string[] = [];
  if (!includeArchived) conceptClauses.push("c.status <> 'archived'");
  if (excludeDrafts) conceptClauses.push("c.status <> 'draft'");
  const conceptWhere = conceptClauses.length > 0 ? `WHERE ${conceptClauses.join(" AND ")}` : "";

  const eventClauses: string[] = ["concept_id IS NOT NULL"];
  const eventParams: string[] = [];
  if (since !== undefined) {
    eventClauses.push("at >= ?");
    eventParams.push(since);
  }
  if (options.allowedEventKindsSql !== undefined) {
    eventClauses.push(`kind IN (${options.allowedEventKindsSql})`);
  }

  const [visibility, conceptRows, eventRows, fallbacks] = await Promise.all([
    acl ? loadCurrentAclVisibility(storage, acl) : Promise.resolve(undefined),
    storage.all<{
      id: string;
      title: string | null;
      type: string;
      status: ConceptStatus;
      reads: number | null;
      cited_by_tasks: number | null;
      last_read_at: string | null;
    }>(
      `SELECT c.id, c.title, c.type, c.status, s.reads, s.cited_by_tasks, s.last_read_at
       FROM concepts c
       LEFT JOIN concept_stats s ON s.concept_id = c.id
       ${conceptWhere}
       ORDER BY c.id ASC`,
    ),
    storage.all<{ concept_id: string; cnt: number }>(
      `SELECT concept_id, COUNT(*) AS cnt
       FROM events
       WHERE ${eventClauses.join(" AND ")}
       GROUP BY concept_id`,
      eventParams,
    ),
    excludeDrafts ? fallbackPublicConcepts(storage) : Promise.resolve([]),
  ]);

  const eventsByConcept = new Map<string, number>();
  for (const row of eventRows) {
    eventsByConcept.set(row.concept_id, Number(row.cnt));
  }

  interface HeatCandidate {
    id: string;
    title?: string;
    type: string;
    folder: string;
    status: ConceptStatus;
    reads: number;
    windowEvents: number;
    citedByTasks: number;
    lastReadAt?: string;
    raw: number;
  }

  const candidates: HeatCandidate[] = [];
  const computeRaw = (
    reads: number,
    windowEvents: number,
    citedByTasks: number,
    lastReadAt: string | undefined,
  ): number => {
    const effectiveReads =
      window === "all" || (since !== undefined && lastReadAt !== undefined && lastReadAt >= since)
        ? reads
        : Math.floor(reads * 0.25);
    return effectiveReads + windowEvents * 2 + citedByTasks;
  };

  for (const row of conceptRows) {
    if (visibility && !visibility.canReadId(row.id)) continue;
    const folder = folderOf(row.id);
    if (folderFilter && !folderFilter.has(folder)) continue;
    if (typeFilter && !typeFilter.has(row.type)) continue;

    const reads = row.reads ?? 0;
    const citedByTasks = row.cited_by_tasks ?? 0;
    const windowEvents = eventsByConcept.get(row.id) ?? 0;
    const lastReadAt = row.last_read_at ?? undefined;
    const raw = computeRaw(reads, windowEvents, citedByTasks, lastReadAt);

    const cand: HeatCandidate = {
      id: row.id,
      type: row.type,
      folder,
      status: row.status,
      reads,
      windowEvents,
      citedByTasks,
      raw,
    };
    if (row.title !== null) cand.title = row.title;
    if (lastReadAt !== undefined) cand.lastReadAt = lastReadAt;
    candidates.push(cand);
  }

  if (excludeDrafts && fallbacks.length > 0) {
    const statsRows = await storage.all<{
      concept_id: string;
      reads: number;
      cited_by_tasks: number;
      last_read_at: string | null;
    }>("SELECT concept_id, reads, cited_by_tasks, last_read_at FROM concept_stats");
    const statsById = new Map(statsRows.map((r) => [r.concept_id, r]));

    for (const fb of fallbacks) {
      if (!includeArchived && fb.state.status === "archived") continue;
      if (acl && !canReadConceptState(acl, fb.id, fb.state)) continue;
      const folder = folderOf(fb.id);
      if (folderFilter && !folderFilter.has(folder)) continue;
      if (typeFilter && !typeFilter.has(fb.state.type)) continue;

      const stats = statsById.get(fb.id);
      const reads = stats?.reads ?? 0;
      const citedByTasks = stats?.cited_by_tasks ?? 0;
      const windowEvents = eventsByConcept.get(fb.id) ?? 0;
      const lastReadAt = stats?.last_read_at ?? undefined;
      const raw = computeRaw(reads, windowEvents, citedByTasks, lastReadAt);

      const cand: HeatCandidate = {
        id: fb.id,
        type: fb.state.type,
        folder,
        status: fb.state.status,
        reads,
        windowEvents,
        citedByTasks,
        raw,
      };
      if (fb.state.title !== undefined) cand.title = fb.state.title;
      if (lastReadAt !== undefined) cand.lastReadAt = lastReadAt;
      candidates.push(cand);
    }
  }

  let maxRaw = 0;
  for (const c of candidates) {
    if (c.raw > maxRaw) maxRaw = c.raw;
  }

  const logDenom = maxRaw === 0 ? 1 : Math.log1p(maxRaw);
  const scored: GraphHeatNode[] = candidates.map((c) => {
    const heat = maxRaw === 0 ? 0 : round4(Math.min(1, Math.log1p(c.raw) / logDenom));
    const node: GraphHeatNode = {
      id: c.id,
      type: c.type,
      folder: c.folder,
      status: c.status,
      heat,
      reads: c.reads,
      window_events: c.windowEvents,
      cited_by_tasks: c.citedByTasks,
    };
    if (c.title !== undefined) node.title = c.title;
    if (c.lastReadAt !== undefined) node.last_read_at = c.lastReadAt;
    return node;
  });

  scored.sort((a, b) => b.heat - a.heat || b.reads - a.reads || a.id.localeCompare(b.id));

  const totalNodes = scored.length;
  const truncated = totalNodes > limit;
  const keptNodes = truncated ? scored.slice(0, limit) : scored;

  const result: GraphHeatResult = {
    window,
    max_raw: maxRaw,
    nodes: keptNodes,
    truncated,
    total_nodes: totalNodes,
  };
  if (since !== undefined) result.since = since;
  return result;
}
