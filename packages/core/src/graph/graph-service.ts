import {
  type AclView,
  canReadConceptState,
  hasReadRestrictions,
  loadCurrentAclVisibility,
} from "../acl/index.js";
import { type Clock, systemClock } from "../clock.js";
import { fallbackPublicConcepts, resolveAsOf } from "../concepts/asof.js";
import type { ChangeService } from "../concepts/change-service.js";
import { decodeMeta, loadRevisionState } from "../concepts/revisions.js";
import { LoredeskError } from "../errors.js";
import type { ConceptStatus } from "../frontmatter.js";
import { formatChangeId } from "../ids.js";
import { extractLinks, extractLinksWithUrls } from "../links.js";
import { jsonExtractText, linksOrderColumn } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import {
  applyGraphHealthFix,
  type GraphAgentViewQuery,
  type GraphAgentViewResult,
  type GraphHealthFixInput,
  type GraphHealthFixResult,
  type GraphHealthQuery,
  type GraphHealthResult,
  type GraphHeatOptions,
  type GraphHeatQuery,
  type GraphHeatResult,
  type GraphLastNightQuery,
  type GraphLastNightResult,
  type GraphModeVisibilityOptions,
  queryGraphAgentView,
  queryGraphHealth,
  queryGraphHeat,
  queryGraphLastNight,
} from "./graph-modes.js";

export const DEFAULT_GRAPH_LIMIT = 2000;
export const MAX_GRAPH_LIMIT = 10_000;
export const DEFAULT_LOCAL_DEPTH = 1;
export const MAX_LOCAL_DEPTH = 3;
export const DEFAULT_SALIENCE = 0.5;
export const DEFAULT_EDGE_WEIGHT = 0.5;
export const SALIENCE_READY_MIN_SLEEPS = 3;

/**
 * Returns `true` when at least {@link SALIENCE_READY_MIN_SLEEPS} committed sleep runs
 * have each effectively changed at least one concept's salience and have not been reverted.
 *
 * A committed sleep counts iff:
 * - `sleeps.state = 'committed'` and `sleeps.change_id IS NOT NULL`,
 * - its commit change has at least one `change_meta` row with `kind = 'salience'` whose
 *   effective value changed (`COALESCE(before_salience, 0.5) <> COALESCE(after_salience, 0.5)`),
 * - no `changes` row `r` exists with `r.reverts = sleeps.change_id` (a later revert-of-revert
 *   does not re-count the sleep).
 *
 * Desk-wide signal: identical for every concept, caller, and `as_of` query.
 */
export async function isSalienceReady(storage: Storage): Promise<boolean> {
  const rows = await storage.all<{ id: number }>(
    `SELECT s.id
     FROM sleeps s
     WHERE s.state = 'committed'
       AND s.change_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM change_meta m
         WHERE m.change_id = s.change_id
           AND m.kind = 'salience'
           AND COALESCE(m.before_salience, ?) <> COALESCE(m.after_salience, ?)
       )
       AND NOT EXISTS (
         SELECT 1
         FROM changes r
         WHERE r.reverts = s.change_id
       )
     LIMIT ?`,
    [DEFAULT_SALIENCE, DEFAULT_SALIENCE, SALIENCE_READY_MIN_SLEEPS],
  );
  return rows.length >= SALIENCE_READY_MIN_SLEEPS;
}

export interface GraphQuery {
  center?: string;
  depth?: number;
  as_of?: string;
  folders?: string[];
  types?: string[];
  include_archived?: boolean;
  limit?: number;
}

export interface GraphNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  salience: number;
  reads: number;
  degree: number;
  orphan: boolean;
  /** Set to "task" only when a row exists in `tasks`; omitted for regular concepts. */
  kind?: "task";
  /** Set only for tasks: full project concept id (e.g. "projects/om-data-plane") when readable per ACL & draft visibility, or null. */
  project_id?: string | null;
  /** Project's `concepts.title`, only when the project exists, has a title, and is readable per ACL & draft visibility. */
  project_title?: string;
}

export interface GraphEdge {
  source: string;
  target: string;
  weight: number;
  kind?: string;
  label?: string;
}

export interface GraphResult {
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: boolean;
  total_nodes: number;
  as_of?: string;
  folders: string[];
  types: string[];
  salience_ready: boolean;
}

interface RawNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  salience: number;
  reads: number;
  kind?: "task";
  project_id?: string | null;
  project_title?: string;
}

interface RawEdge {
  source: string;
  target: string;
  weight: number;
  kind?: string;
  label?: string;
}

/** Returns the top-level folder segment of a concept id, or "" for root-level concepts. */
export function folderOf(id: string): string {
  const slash = id.indexOf("/");
  return slash === -1 ? "" : id.slice(0, slash);
}

function addDedupedEdge(map: Map<string, RawEdge>, edge: RawEdge): void {
  if (edge.source === edge.target) return;
  const key = `${edge.source}\0${edge.target}`;
  const existing = map.get(key);
  if (!existing) {
    map.set(key, edge);
    return;
  }
  if (edge.weight > existing.weight) existing.weight = edge.weight;
  if (existing.kind === undefined && edge.kind !== undefined) existing.kind = edge.kind;
  if (existing.label === undefined && edge.label !== undefined) existing.label = edge.label;
}

export interface GraphServiceOptions {
  storage: Storage;
  clock?: Clock;
  changes?: ChangeService;
}

/**
 * Read-only graph query service backing Local Graph (1-3 hops around a concept),
 * Explore Graph (whole desk with folder/type filters and as_of time travel),
 * and Graph Modes (last night, health + fixes, agent view, usage heat).
 * UI/REST only: never exposed as an MCP tool.
 */
export class GraphService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #changes: ChangeService | undefined;

  constructor(options: GraphServiceOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock ?? systemClock;
    this.#changes = options.changes;
  }

  async getLastNight(
    query: GraphLastNightQuery = {},
    options: GraphModeVisibilityOptions = {},
  ): Promise<GraphLastNightResult> {
    return queryGraphLastNight(this.#storage, query, options);
  }

  async getHealth(
    query: GraphHealthQuery = {},
    options: GraphModeVisibilityOptions = {},
  ): Promise<GraphHealthResult> {
    return queryGraphHealth(this.#storage, query, options);
  }

  async applyHealthFix(
    actor: string,
    input: GraphHealthFixInput,
    options: { acl?: AclView | null; changes?: ChangeService } = {},
  ): Promise<GraphHealthFixResult> {
    const changes = options.changes ?? this.#changes;
    if (!changes) {
      throw new Error("GraphService requires a ChangeService to apply health fixes");
    }
    return applyGraphHealthFix(this.#storage, changes, actor, input, {
      acl: options.acl ?? null,
    });
  }

  async getAgentView(
    caller: string,
    query: GraphAgentViewQuery = {},
    options: { callerAcl?: AclView | null } = {},
  ): Promise<GraphAgentViewResult> {
    return queryGraphAgentView(this.#storage, caller, query, options);
  }

  async getHeat(
    query: GraphHeatQuery = {},
    options: GraphHeatOptions = {},
  ): Promise<GraphHeatResult> {
    return queryGraphHeat(this.#storage, this.#clock, query, options);
  }

  async getGraph(
    query: GraphQuery = {},
    options: {
      excludeDrafts?: boolean;
      isHiddenLink?: (url: string, fromId: string) => boolean;
      acl?: AclView | null;
    } = {},
  ): Promise<GraphResult> {
    const excludeDrafts = options.excludeDrafts ?? false;
    const isHiddenLink = options.isHiddenLink;
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    const includeArchived = query.include_archived ?? false;
    const limit = Math.min(
      Math.max(Math.trunc(query.limit ?? DEFAULT_GRAPH_LIMIT), 1),
      MAX_GRAPH_LIMIT,
    );
    const depth = Math.min(
      Math.max(Math.trunc(query.depth ?? DEFAULT_LOCAL_DEPTH), 1),
      MAX_LOCAL_DEPTH,
    );

    const { rawNodes, rawEdges, resolvedAsOf } =
      query.as_of !== undefined
        ? await this.#loadAsOf(query.as_of, includeArchived, excludeDrafts, isHiddenLink, acl)
        : await this.#loadCurrent(includeArchived, excludeDrafts, isHiddenLink, acl);

    const nodeById = new Map<string, RawNode>();
    const folderSet = new Set<string>();
    const typeSet = new Set<string>();
    for (const node of rawNodes) {
      nodeById.set(node.id, node);
      folderSet.add(node.folder);
      typeSet.add(node.type);
    }

    // Keep only edges between existing nodes in the snapshot and build undirected adjacency.
    const validEdges: RawEdge[] = [];
    const degreeMap = new Map<string, number>();
    const neighbors = new Map<string, Set<string>>();

    for (const edge of rawEdges) {
      if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
      validEdges.push(edge);
      degreeMap.set(edge.source, (degreeMap.get(edge.source) ?? 0) + 1);
      degreeMap.set(edge.target, (degreeMap.get(edge.target) ?? 0) + 1);
      let srcSet = neighbors.get(edge.source);
      if (!srcSet) {
        srcSet = new Set();
        neighbors.set(edge.source, srcSet);
      }
      srcSet.add(edge.target);
      let dstSet = neighbors.get(edge.target);
      if (!dstSet) {
        dstSet = new Set();
        neighbors.set(edge.target, dstSet);
      }
      dstSet.add(edge.source);
    }

    let hopDistance: Map<string, number> | undefined;
    let candidateNodes: RawNode[];

    if (query.center !== undefined) {
      if (!nodeById.has(query.center)) {
        throw new LoredeskError("NOT_FOUND", `Concept '${query.center}' does not exist`, {
          id: query.center,
        });
      }
      hopDistance = new Map<string, number>([[query.center, 0]]);
      const queue: string[] = [query.center];
      let head = 0;
      while (head < queue.length) {
        const current = queue[head++];
        if (current === undefined) break;
        const dist = hopDistance.get(current) ?? 0;
        if (dist >= depth) continue;
        const nextSet = neighbors.get(current);
        if (!nextSet) continue;
        for (const next of nextSet) {
          if (!hopDistance.has(next)) {
            hopDistance.set(next, dist + 1);
            queue.push(next);
          }
        }
      }
      candidateNodes = [];
      for (const id of hopDistance.keys()) {
        const node = nodeById.get(id);
        if (node) candidateNodes.push(node);
      }
    } else {
      candidateNodes = rawNodes;
    }

    const folderFilter =
      query.folders !== undefined && query.folders.length > 0 ? new Set(query.folders) : undefined;
    const typeFilter =
      query.types !== undefined && query.types.length > 0 ? new Set(query.types) : undefined;

    const filteredNodes = candidateNodes.filter((node) => {
      if (query.center !== undefined && node.id === query.center) return true;
      if (folderFilter && !folderFilter.has(node.folder)) return false;
      if (typeFilter && !typeFilter.has(node.type)) return false;
      return true;
    });

    const totalNodes = filteredNodes.length;
    const truncated = totalNodes > limit;

    // Sort deterministically: closest hops first (for local graph), then highest salience & degree.
    const sortedNodes = [...filteredNodes].sort((a, b) => {
      if (hopDistance) {
        const da = hopDistance.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const db = hopDistance.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        if (da !== db) return da - db;
      }
      if (b.salience !== a.salience) return b.salience - a.salience;
      const degA = degreeMap.get(a.id) ?? 0;
      const degB = degreeMap.get(b.id) ?? 0;
      if (degB !== degA) return degB - degA;
      return a.id.localeCompare(b.id);
    });

    const keptNodes = truncated ? sortedNodes.slice(0, limit) : sortedNodes;
    const keptIds = new Set(keptNodes.map((n) => n.id));

    const nodes: GraphNode[] = keptNodes.map((n) => {
      const degree = degreeMap.get(n.id) ?? 0;
      const out: GraphNode = {
        id: n.id,
        type: n.type,
        folder: n.folder,
        status: n.status,
        salience: n.salience,
        reads: n.reads,
        degree,
        orphan: degree === 0,
      };
      if (n.title !== undefined) out.title = n.title;
      if (n.kind !== undefined) out.kind = n.kind;
      if (n.project_id !== undefined) out.project_id = n.project_id;
      if (n.project_title !== undefined) out.project_title = n.project_title;
      return out;
    });

    const edges: GraphEdge[] = [];
    for (const e of validEdges) {
      if (!keptIds.has(e.source) || !keptIds.has(e.target)) continue;
      const out: GraphEdge = {
        source: e.source,
        target: e.target,
        weight: e.weight,
      };
      if (e.kind !== undefined) out.kind = e.kind;
      if (e.label !== undefined) out.label = e.label;
      edges.push(out);
    }

    // Always report the current desk-wide salience readiness, including for `as_of` queries.
    const salienceReady = await isSalienceReady(this.#storage);

    const result: GraphResult = {
      nodes,
      edges,
      truncated,
      total_nodes: totalNodes,
      folders: [...folderSet].sort(),
      types: [...typeSet].sort(),
      salience_ready: salienceReady,
    };
    if (resolvedAsOf !== undefined) result.as_of = resolvedAsOf;
    return result;
  }

  async #loadCurrent(
    includeArchived: boolean,
    excludeDrafts: boolean,
    isHiddenLink?: (url: string, fromId: string) => boolean,
    acl: AclView | null = null,
  ): Promise<{
    rawNodes: RawNode[];
    rawEdges: RawEdge[];
    resolvedAsOf?: string;
  }> {
    const visibility = acl ? await loadCurrentAclVisibility(this.#storage, acl) : undefined;
    const clauses: string[] = [];
    if (!includeArchived) clauses.push("c.status <> 'archived'");
    if (excludeDrafts) clauses.push("c.status <> 'draft'");
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const conceptRows = await this.#storage.all<{
      id: string;
      title: string | null;
      type: string;
      status: ConceptStatus;
      salience: number | null;
      reads: number | null;
      task_concept_id: string | null;
      project_id: string | null;
      project_title: string | null;
      project_status: ConceptStatus | null;
    }>(
      `SELECT c.id, c.title, c.type, c.status, s.salience, s.reads,
              t.concept_id AS task_concept_id, t.project_id, pc.title AS project_title, pc.status AS project_status
       FROM concepts c
       LEFT JOIN concept_stats s ON s.concept_id = c.id
       LEFT JOIN tasks t         ON t.concept_id = c.id
       LEFT JOIN concepts pc     ON pc.id = t.project_id
       ${where}
       ORDER BY c.id`,
    );

    const rawNodes: RawNode[] = [];
    for (const row of conceptRows) {
      if (visibility && !visibility.canReadId(row.id)) continue;
      const node: RawNode = {
        id: row.id,
        type: row.type,
        folder: folderOf(row.id),
        status: row.status,
        salience: row.salience ?? DEFAULT_SALIENCE,
        reads: row.reads ?? 0,
      };
      if (row.title !== null) node.title = row.title;
      if (row.task_concept_id !== null) {
        node.kind = "task";
        const canSeeProject =
          row.project_id !== null &&
          (!visibility || visibility.canReadId(row.project_id)) &&
          (!excludeDrafts || row.project_status !== "draft");
        node.project_id = canSeeProject ? row.project_id : null;
        if (canSeeProject && row.project_title !== null) {
          node.project_title = row.project_title;
        }
      }
      rawNodes.push(node);
    }

    const fallbackIds = new Set<string>();
    const edgeMap = new Map<string, RawEdge>();
    const canReadCurrentNode = (id: string): boolean =>
      fallbackIds.has(id) || (visibility ? visibility.canReadId(id) : true);

    if (excludeDrafts) {
      const fallbacks = await fallbackPublicConcepts(this.#storage);
      const statsRows =
        fallbacks.length > 0
          ? await this.#storage.all<{ concept_id: string; salience: number; reads: number }>(
              "SELECT concept_id, salience, reads FROM concept_stats",
            )
          : [];
      const statsById = new Map(statsRows.map((r) => [r.concept_id, r]));
      const visibleFallbacks = fallbacks.filter((fb) => {
        if (!includeArchived && fb.state.status === "archived") return false;
        if (acl && !canReadConceptState(acl, fb.id, fb.state)) return false;
        return true;
      });
      const fallbackTaskById = new Map<
        string,
        {
          project_id: string | null;
          project_title: string | null;
          project_status: ConceptStatus | null;
        }
      >();
      if (visibleFallbacks.length > 0) {
        const placeholders = visibleFallbacks.map(() => "?").join(", ");
        const fbTaskRows = await this.#storage.all<{
          concept_id: string;
          project_id: string | null;
          project_title: string | null;
          project_status: ConceptStatus | null;
        }>(
          `SELECT t.concept_id, t.project_id, pc.title AS project_title, pc.status AS project_status
           FROM tasks t
           LEFT JOIN concepts pc ON pc.id = t.project_id
           WHERE t.concept_id IN (${placeholders})`,
          visibleFallbacks.map((fb) => fb.id),
        );
        for (const tr of fbTaskRows) {
          fallbackTaskById.set(tr.concept_id, tr);
        }
      }
      for (const fb of visibleFallbacks) {
        fallbackIds.add(fb.id);
        const node: RawNode = {
          id: fb.id,
          type: fb.state.type,
          folder: folderOf(fb.id),
          status: fb.state.status,
          salience: statsById.get(fb.id)?.salience ?? DEFAULT_SALIENCE,
          reads: statsById.get(fb.id)?.reads ?? 0,
        };
        if (fb.state.title !== undefined) node.title = fb.state.title;
        const fbTask = fallbackTaskById.get(fb.id);
        if (fbTask) {
          node.kind = "task";
          const canSeeProject =
            fbTask.project_id !== null &&
            (!visibility || visibility.canReadId(fbTask.project_id)) &&
            (!excludeDrafts || fbTask.project_status !== "draft");
          node.project_id = canSeeProject ? fbTask.project_id : null;
          if (canSeeProject && fbTask.project_title !== null) {
            node.project_title = fbTask.project_title;
          }
        }
        rawNodes.push(node);
      }
      for (const fb of visibleFallbacks) {
        if (isHiddenLink) {
          for (const link of extractLinksWithUrls(fb.state.body, fb.id)) {
            if (isHiddenLink(link.url, fb.id)) continue;
            if (!canReadCurrentNode(link.dst)) continue;
            const edge: RawEdge = {
              source: fb.id,
              target: link.dst,
              weight: DEFAULT_EDGE_WEIGHT,
            };
            if (link.label !== "") edge.label = link.label;
            addDedupedEdge(edgeMap, edge);
          }
        } else {
          for (const link of extractLinks(fb.state.body, fb.id)) {
            if (!canReadCurrentNode(link.dst)) continue;
            const edge: RawEdge = {
              source: fb.id,
              target: link.dst,
              weight: DEFAULT_EDGE_WEIGHT,
            };
            if (link.label !== "") edge.label = link.label;
            addDedupedEdge(edgeMap, edge);
          }
        }
      }
      if (fallbackIds.size > 0) {
        rawNodes.sort((a, b) => a.id.localeCompare(b.id));
      }
    }

    const ordCol = linksOrderColumn(this.#storage.dialect);
    const linkRows = await this.#storage.all<{
      src: string;
      dst: string;
      label: string | null;
      weight: number;
      kind: string | null;
    }>(`SELECT src, dst, label, weight, kind FROM links ORDER BY ${ordCol}`);

    for (const row of linkRows) {
      if (fallbackIds.has(row.src)) continue;
      if (visibility && (!visibility.canReadId(row.src) || !canReadCurrentNode(row.dst))) continue;
      if (isHiddenLink?.(`/${row.dst}`, row.src)) continue;
      const edge: RawEdge = {
        source: row.src,
        target: row.dst,
        weight: row.weight,
      };
      if (row.kind !== null && row.kind !== "") edge.kind = row.kind;
      if (row.label !== null && row.label !== "") edge.label = row.label;
      addDedupedEdge(edgeMap, edge);
    }

    return { rawNodes, rawEdges: [...edgeMap.values()] };
  }

  async #loadAsOf(
    asOf: string,
    includeArchived: boolean,
    excludeDrafts: boolean,
    isHiddenLink?: (url: string, fromId: string) => boolean,
    acl: AclView | null = null,
  ): Promise<{
    rawNodes: RawNode[];
    rawEdges: RawEdge[];
    resolvedAsOf: string;
  }> {
    const changeId = await resolveAsOf(this.#storage, asOf);
    const resolvedAsOf = formatChangeId(changeId);
    if (changeId === 0) {
      return { rawNodes: [], rawEdges: [], resolvedAsOf };
    }

    // concept_stats are current operational counters, not historically versioned;
    // as_of nodes show current stats when the concept still exists and defaults (0.5 / 0) if deleted.
    // Current `tasks` table is also joined as MVP since a task's project rarely changes.
    const visibility = acl ? await loadCurrentAclVisibility(this.#storage, acl) : undefined;
    const snapshotStatus = jsonExtractText(this.#storage.dialect, "snapshot", "status");
    const draftFilter = excludeDrafts
      ? `AND (snapshot IS NULL OR COALESCE(${snapshotStatus}, 'published') <> 'draft')`
      : "";
    const revRows = await this.#storage.all<{
      concept_id: string;
      version: number;
      snapshot: string;
      current_version: number | null;
      salience: number | null;
      reads: number | null;
      current_status: ConceptStatus | null;
      task_concept_id: string | null;
      project_id: string | null;
      project_title: string | null;
      project_status: ConceptStatus | null;
    }>(
      `SELECT r.concept_id, r.version, r.snapshot, c.version AS current_version, c.status AS current_status, s.salience, s.reads,
              t.concept_id AS task_concept_id, t.project_id, pc.title AS project_title, pc.status AS project_status
       FROM concept_revisions r
       INNER JOIN (
         SELECT concept_id, MAX(version) AS max_v
         FROM concept_revisions
         WHERE change_id <= ? ${draftFilter}
         GROUP BY concept_id
       ) latest ON r.concept_id = latest.concept_id AND r.version = latest.max_v
       LEFT JOIN concepts c ON c.id = r.concept_id
       LEFT JOIN concept_stats s ON s.concept_id = r.concept_id
       LEFT JOIN tasks t ON t.concept_id = r.concept_id
       LEFT JOIN concepts pc ON pc.id = t.project_id
       WHERE r.snapshot IS NOT NULL
       ORDER BY r.concept_id`,
      [changeId],
    );

    const rawNodes: RawNode[] = [];
    const unchangedIds = new Set<string>();
    const changedRevisions: { id: string; version: number }[] = [];

    for (const row of revRows) {
      const meta = decodeMeta(row.snapshot);
      if (excludeDrafts && meta.status === "draft") continue;
      if (!includeArchived && meta.status === "archived") continue;
      if (acl && !canReadConceptState(acl, row.concept_id, meta)) continue;
      const node: RawNode = {
        id: row.concept_id,
        type: meta.type,
        folder: folderOf(row.concept_id),
        status: meta.status,
        salience: row.salience ?? DEFAULT_SALIENCE,
        reads: row.reads ?? 0,
      };
      if (meta.title !== undefined) node.title = meta.title;
      if (row.task_concept_id !== null) {
        node.kind = "task";
        const canSeeProject =
          row.project_id !== null &&
          (!visibility || visibility.canReadId(row.project_id)) &&
          (!excludeDrafts || row.project_status !== "draft");
        node.project_id = canSeeProject ? row.project_id : null;
        if (canSeeProject && row.project_title !== null) {
          node.project_title = row.project_title;
        }
      }
      rawNodes.push(node);

      if (
        row.current_version !== null &&
        row.current_version === row.version &&
        (!excludeDrafts || row.current_status !== "draft")
      ) {
        unchangedIds.add(row.concept_id);
      } else {
        changedRevisions.push({ id: row.concept_id, version: row.version });
      }
    }

    const edgeMap = new Map<string, RawEdge>();

    // Reuse indexed links (including weight & kind) for concepts unchanged since as_of.
    if (unchangedIds.size > 0) {
      const ordCol = linksOrderColumn(this.#storage.dialect);
      const linkRows = await this.#storage.all<{
        src: string;
        dst: string;
        label: string | null;
        weight: number;
        kind: string | null;
      }>(`SELECT src, dst, label, weight, kind FROM links ORDER BY ${ordCol}`);
      for (const row of linkRows) {
        if (!unchangedIds.has(row.src)) continue;
        if (isHiddenLink?.(`/${row.dst}`, row.src)) continue;
        const edge: RawEdge = {
          source: row.src,
          target: row.dst,
          weight: row.weight,
        };
        if (row.kind !== null && row.kind !== "") edge.kind = row.kind;
        if (row.label !== null && row.label !== "") edge.label = row.label;
        addDedupedEdge(edgeMap, edge);
      }
    }

    // Reconstruct links from historical bodies only for concepts modified or deleted after as_of.
    for (const rev of changedRevisions) {
      const state = await loadRevisionState(this.#storage, rev.id, rev.version);
      if (!state) continue;
      if (isHiddenLink) {
        for (const link of extractLinksWithUrls(state.body, rev.id)) {
          if (isHiddenLink(link.url, rev.id)) continue;
          const edge: RawEdge = {
            source: rev.id,
            target: link.dst,
            weight: DEFAULT_EDGE_WEIGHT,
          };
          if (link.label !== "") edge.label = link.label;
          addDedupedEdge(edgeMap, edge);
        }
      } else {
        for (const link of extractLinks(state.body, rev.id)) {
          const edge: RawEdge = {
            source: rev.id,
            target: link.dst,
            weight: DEFAULT_EDGE_WEIGHT,
          };
          if (link.label !== "") edge.label = link.label;
          addDedupedEdge(edgeMap, edge);
        }
      }
    }

    return { rawNodes, rawEdges: [...edgeMap.values()], resolvedAsOf };
  }
}
