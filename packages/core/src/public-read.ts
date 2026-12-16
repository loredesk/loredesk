import type { Clock } from "./clock.js";
import {
  fallbackPublicConcepts,
  type HistoricalConcept,
  publicConceptAt,
  publicConceptsAt,
  resolveAsOf,
} from "./concepts/asof.js";
import {
  type ChangeKind,
  type ChangeService,
  type ConceptRow,
  conceptFromState,
  loadState,
} from "./concepts/change-service.js";
import { decodeMeta } from "./concepts/revisions.js";
import {
  computeTaskRollup,
  currentTaskFields,
  leaseLive,
  type TaskRow,
} from "./concepts/structured.js";
import type { Concept, DiffResult, HistoryEntry, ReadInput, ReadResult } from "./concepts/types.js";
import type {
  ChangeSummary,
  ConceptListItem,
  EventItem,
  ListChangesQuery,
  ListConceptsQuery,
  ListEventsQuery,
  ListTasksQuery,
  ProjectSummary,
  ProjectTaskCounts,
  TaskListItem,
} from "./contracts/rest.js";
import { LoredeskError } from "./errors.js";
import type { ConceptStatus } from "./frontmatter.js";
import {
  folderOf,
  type GraphQuery,
  type GraphResult,
  type GraphService,
} from "./graph/graph-service.js";
import { formatChangeId, parseChangeId } from "./ids.js";
import { extractLinks } from "./links.js";
import type { SearchInput, SearchResult, SearchService } from "./search/search-service.js";
import type { SqlValue, Storage } from "./storage/types.js";
import { type OrientResult, RECENT_CHANGES } from "./tasks/inbox-service.js";
import { expireExpiredLeases } from "./tasks/lifecycle.js";
import { isFinished } from "./tasks/state.js";
import type { TaskFields, TaskState, TaskStateName } from "./tasks/types.js";

/** Redacted actor shape returned to anonymous callers in `public-read` mode. */
export interface PublicActorSummary {
  id: string;
  name: string;
}

/**
 * SQL predicate matching a `changes` row (aliased as `ch`) that touched at least one
 * publicly visible revision (a non-draft snapshot, or a tombstone of a previously
 * published/archived concept).
 */
const PUBLIC_CHANGE_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM concept_revisions r
  WHERE r.change_id = ch.id
    AND (
      (r.snapshot IS NOT NULL AND COALESCE(json_extract(r.snapshot, '$.status'), 'published') <> 'draft')
      OR (
        r.snapshot IS NULL
        AND EXISTS (
          SELECT 1 FROM concept_revisions prev
          WHERE prev.concept_id = r.concept_id
            AND prev.version < r.version
            AND prev.snapshot IS NOT NULL
            AND COALESCE(json_extract(prev.snapshot, '$.status'), 'published') <> 'draft'
        )
      )
    )
)`;

/** SQL predicate matching concept ids that have at least one non-draft non-deleted revision. */
const CONCEPT_HAS_PUBLIC_REVISION_SQL = `EXISTS (
  SELECT 1 FROM concept_revisions r
  WHERE r.concept_id = e.concept_id
    AND r.snapshot IS NOT NULL
    AND COALESCE(json_extract(r.snapshot, '$.status'), 'published') <> 'draft'
)`;

function uniqueInOrder(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

async function historicalPublicTaskFields(
  db: Storage,
  id: string,
  task: TaskState,
  changeId: number,
  allConcepts: readonly HistoricalConcept[],
): Promise<TaskFields> {
  let ready = true;
  for (const dep of task.depends_on) {
    const past = await publicConceptAt(db, dep, changeId);
    const state = past?.state.task?.state;
    if (state !== undefined && !isFinished(state)) ready = false;
  }
  const fields: TaskFields = { ...task, ready };
  const childStates: TaskStateName[] = [];
  for (const c of allConcepts) {
    if (c.state.task?.parent === id) childStates.push(c.state.task.state);
  }
  const rollup = computeTaskRollup(childStates);
  if (rollup) fields.children = rollup;
  return fields;
}

/**
 * Redacted read-only views for anonymous callers in `public-read` mode.
 *
 * Enforces:
 * - Zero draft exposure (draft-only concepts behave as missing/NOT_FOUND; concepts
 *   with a pending draft revision fall back to their latest non-draft revision).
 * - Zero scratchpad exposure.
 * - Actors redacted to `{ id, name }`.
 * - Draft-only changes and events filtered out.
 */
export class PublicReadService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #changes: ChangeService;
  readonly #search: SearchService;
  readonly #graph: GraphService;

  constructor(options: {
    storage: Storage;
    clock: Clock;
    changes: ChangeService;
    search: SearchService;
    graph: GraphService;
  }) {
    this.#storage = options.storage;
    this.#clock = options.clock;
    this.#changes = options.changes;
    this.#search = options.search;
    this.#graph = options.graph;
  }

  async orient(): Promise<OrientResult> {
    return this.#storage.transaction(async (tx) => {
      const counts = new Map<string, number>();
      const sectionRows = await tx.all<{ path: string; concepts: number }>(
        `SELECT substr(id, 1, instr(id, '/') - 1) AS path, COUNT(*) AS concepts
         FROM concepts
         WHERE instr(id, '/') > 0 AND status = 'published'
         GROUP BY path ORDER BY path`,
      );
      for (const row of sectionRows) {
        counts.set(row.path, row.concepts);
      }
      const fallbacks = await fallbackPublicConcepts(tx);
      for (const fb of fallbacks) {
        if (fb.state.status !== "published") continue;
        const folder = folderOf(fb.id);
        if (folder !== "") {
          counts.set(folder, (counts.get(folder) ?? 0) + 1);
        }
      }
      const sections = [...counts.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([path, concepts]) => ({ path, concepts }));

      const changes = await tx.all<{
        id: number;
        at: string;
        actor: string | null;
        message: string | null;
      }>(
        `SELECT ch.id, ch.at, ch.actor, ch.message
         FROM changes ch
         WHERE ${PUBLIC_CHANGE_EXISTS_SQL}
         ORDER BY ch.id DESC LIMIT ?`,
        [RECENT_CHANGES],
      );
      const recent_changes: OrientResult["recent_changes"] = [];
      for (const change of changes) {
        let title = change.message;
        if (title === null || title === "") {
          const touched = await tx.all<{
            concept_id: string;
            snapshot: string | null;
            current_title: string | null;
            current_status: ConceptStatus | null;
          }>(
            `SELECT r.concept_id, r.snapshot, c.title AS current_title, c.status AS current_status
             FROM concept_revisions r
             LEFT JOIN concepts c ON c.id = r.concept_id
             WHERE r.change_id = ?
               AND (r.snapshot IS NULL OR COALESCE(json_extract(r.snapshot, '$.status'), 'published') <> 'draft')
             ORDER BY r.concept_id LIMIT 4`,
            [change.id],
          );
          const names = touched.slice(0, 3).map((t) => {
            if (
              t.current_status !== null &&
              t.current_status !== "draft" &&
              t.current_title !== null
            ) {
              return t.current_title;
            }
            if (t.snapshot !== null) {
              return decodeMeta(t.snapshot).title ?? t.concept_id;
            }
            return t.concept_id;
          });
          title = names.join(", ") + (touched.length > 3 ? ", …" : "");
        }
        recent_changes.push({
          id: formatChangeId(change.id),
          title,
          at: change.at,
          author: change.actor ?? "system",
        });
      }

      return {
        actor: "anonymous",
        sections,
        my_open_tasks: [],
        inbox_cursor: 0,
        recent_changes,
      };
    });
  }

  async search(input: SearchInput): Promise<SearchResult> {
    return this.#search.search({ ...input, include_drafts: false }, { excludeDrafts: true });
  }

  async read(input: ReadInput): Promise<ReadResult> {
    if (input.as_of === undefined) {
      await expireExpiredLeases(this.#changes);
    }
    const db = this.#storage;
    const now = this.#clock.now();
    const ids = uniqueInOrder(input.ids);
    const concepts: Concept[] = [];
    const missing: string[] = [];

    if (input.as_of !== undefined) {
      const changeId = await resolveAsOf(db, input.as_of);
      let snapshot: HistoricalConcept[] | undefined;
      const allAt = async () => {
        snapshot ??= await publicConceptsAt(db, changeId);
        return snapshot;
      };
      let backlinks: Map<string, Set<string>> | undefined;
      if (input.with_backlinks) {
        backlinks = new Map();
        for (const c of await allAt()) {
          for (const link of extractLinks(c.state.body, c.id)) {
            let set = backlinks.get(link.dst);
            if (!set) {
              set = new Set();
              backlinks.set(link.dst, set);
            }
            set.add(c.id);
          }
        }
      }
      for (const id of ids) {
        const found = await publicConceptAt(db, id, changeId);
        if (!found) {
          missing.push(id);
          continue;
        }
        const concept = conceptFromState(
          id,
          found.state,
          { author: found.author, version: found.version, updated_at: found.at },
          uniqueInOrder(extractLinks(found.state.body, id).map((l) => l.dst)),
        );
        if (found.state.task) {
          concept.task = await historicalPublicTaskFields(
            db,
            id,
            found.state.task,
            changeId,
            await allAt(),
          );
        }
        if (backlinks) concept.backlinks = [...(backlinks.get(id) ?? [])].sort();
        concepts.push(concept);
      }
      return { concepts, missing };
    }

    let fallbacksCache: HistoricalConcept[] | undefined;
    let fallbackBacklinks: Map<string, Set<string>> | undefined;
    const getFallbacks = async () => {
      fallbacksCache ??= await fallbackPublicConcepts(db);
      return fallbacksCache;
    };
    const getFallbackBacklinks = async () => {
      if (fallbackBacklinks) return fallbackBacklinks;
      fallbackBacklinks = new Map();
      for (const fb of await getFallbacks()) {
        for (const link of extractLinks(fb.state.body, fb.id)) {
          let set = fallbackBacklinks.get(link.dst);
          if (!set) {
            set = new Set();
            fallbackBacklinks.set(link.dst, set);
          }
          set.add(fb.id);
        }
      }
      return fallbackBacklinks;
    };

    const computeBacklinks = async (targetId: string): Promise<string[]> => {
      const rows = await db.all<{ src: string }>(
        `SELECT DISTINCT l.src
         FROM links l
         JOIN concepts c ON c.id = l.src
         WHERE l.dst = ? AND c.status <> 'draft'
         ORDER BY l.src`,
        [targetId],
      );
      const set = new Set(rows.map((r) => r.src));
      const fbMap = await getFallbackBacklinks();
      for (const src of fbMap.get(targetId) ?? []) {
        set.add(src);
      }
      return [...set].sort();
    };

    for (const id of ids) {
      const row = await db.get<ConceptRow>("SELECT * FROM concepts WHERE id = ?", [id]);
      if (!row) {
        missing.push(id);
        continue;
      }
      if (row.status === "draft") {
        const fb = await publicConceptAt(db, id);
        if (!fb) {
          missing.push(id);
          continue;
        }
        const concept = conceptFromState(
          id,
          fb.state,
          { author: fb.author, version: fb.version, updated_at: fb.at },
          uniqueInOrder(extractLinks(fb.state.body, id).map((l) => l.dst)),
        );
        if (fb.state.task) {
          concept.task = await currentTaskFields(db, id, fb.state.task, now);
        }
        if (input.with_backlinks) {
          concept.backlinks = await computeBacklinks(id);
        }
        concepts.push(concept);
        continue;
      }
      const state = await loadState(db, row);
      const links = await db.all<{ dst: string }>(
        "SELECT dst FROM links WHERE src = ? ORDER BY rowid",
        [id],
      );
      const concept = conceptFromState(id, state, row, uniqueInOrder(links.map((l) => l.dst)));
      if (state.task) concept.task = await currentTaskFields(db, id, state.task, now);
      if (input.with_backlinks) {
        concept.backlinks = await computeBacklinks(id);
      }
      concepts.push(concept);
    }
    return { concepts, missing };
  }

  async listConcepts(query: ListConceptsQuery = {}): Promise<ConceptListItem[]> {
    if (query.status === "draft") return [];

    const clauses: string[] = ["status <> 'draft'"];
    const params: (string | number)[] = [];
    if (query.status !== undefined) {
      clauses.push("status = ?");
      params.push(query.status);
    } else if (!query.include_archived) {
      clauses.push("status <> 'archived'");
    }
    if (query.type !== undefined) {
      clauses.push("type = ?");
      params.push(query.type);
    }
    const normalizedUnder = query.under?.replace(/\/+$/, "");
    if (normalizedUnder !== undefined && normalizedUnder !== "") {
      clauses.push("(id = ? OR substr(id, 1, ?) = ?)");
      params.push(normalizedUnder, normalizedUnder.length + 1, `${normalizedUnder}/`);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 100), 1), 500);
    params.push(limit);

    const rows = await this.#storage.all<{
      id: string;
      type: string;
      title: string | null;
      description: string | null;
      tags: string;
      status: ConceptStatus;
      author: string | null;
      version: number;
      updated_at: string;
    }>(
      `SELECT id, type, title, description, tags, status, author, version, updated_at
       FROM concepts ${where} ORDER BY updated_at DESC, id ASC LIMIT ?`,
      params,
    );

    const items: ConceptListItem[] = rows.map((row) => {
      const item: ConceptListItem = {
        id: row.id,
        type: row.type,
        tags: JSON.parse(row.tags) as string[],
        status: row.status,
        version: row.version,
        updated_at: row.updated_at,
      };
      if (row.title !== null) item.title = row.title;
      if (row.description !== null) item.description = row.description;
      if (row.author !== null) item.author = row.author;
      return item;
    });

    const fallbacks = await fallbackPublicConcepts(this.#storage);
    let addedFallback = false;
    for (const fb of fallbacks) {
      if (query.status !== undefined && fb.state.status !== query.status) continue;
      if (query.status === undefined && !query.include_archived && fb.state.status === "archived") {
        continue;
      }
      if (query.type !== undefined && fb.state.type !== query.type) continue;
      if (
        normalizedUnder !== undefined &&
        normalizedUnder !== "" &&
        fb.id !== normalizedUnder &&
        !fb.id.startsWith(`${normalizedUnder}/`)
      ) {
        continue;
      }
      const item: ConceptListItem = {
        id: fb.id,
        type: fb.state.type,
        tags: fb.state.tags,
        status: fb.state.status,
        version: fb.version,
        updated_at: fb.at,
      };
      if (fb.state.title !== undefined) item.title = fb.state.title;
      if (fb.state.description !== undefined) item.description = fb.state.description;
      if (fb.author !== null) item.author = fb.author;
      items.push(item);
      addedFallback = true;
    }

    if (addedFallback) {
      items.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
    }
    return items.slice(0, limit);
  }

  async history(id: string): Promise<HistoryEntry[]> {
    const rows = await this.#storage.all<{
      version: number;
      change_id: number;
      snapshot: string | null;
      at: string;
      actor: string | null;
      kind: string;
      message: string | null;
    }>(
      `SELECT r.version, r.change_id, r.snapshot, c.at, c.actor, c.kind, c.message
       FROM concept_revisions r JOIN changes c ON c.id = r.change_id
       WHERE r.concept_id = ? ORDER BY r.version DESC`,
      [id],
    );

    const visible: HistoryEntry[] = [];
    let hasPublishedOrArchived = false;
    for (const row of rows) {
      if (row.snapshot !== null) {
        const meta = decodeMeta(row.snapshot);
        if (meta.status === "draft") continue;
        hasPublishedOrArchived = true;
        const entry: HistoryEntry = {
          version: row.version,
          change: formatChangeId(row.change_id),
          at: row.at,
          kind: row.kind,
          deleted: false,
          status: meta.status,
        };
        if (row.actor !== null) entry.actor = row.actor;
        if (row.message !== null) entry.message = row.message;
        if (meta.title !== undefined) entry.title = meta.title;
        visible.push(entry);
      } else {
        const entry: HistoryEntry = {
          version: row.version,
          change: formatChangeId(row.change_id),
          at: row.at,
          kind: row.kind,
          deleted: true,
        };
        if (row.actor !== null) entry.actor = row.actor;
        if (row.message !== null) entry.message = row.message;
        visible.push(entry);
      }
    }

    if (!hasPublishedOrArchived || visible.length === 0) {
      throw new LoredeskError("NOT_FOUND", `${id} has no history`, { id });
    }
    return visible;
  }

  async diff(id: string, from: number, to: number): Promise<DiffResult> {
    // Verify the concept has at least one non-draft revision and neither target version is a draft.
    const visibleHistory = await this.history(id);
    const visibleVersions = new Set(visibleHistory.map((h) => h.version));
    if (!visibleVersions.has(from) || !visibleVersions.has(to)) {
      const missingVersion = !visibleVersions.has(from) ? from : to;
      throw new LoredeskError("NOT_FOUND", `${id} has no version ${missingVersion}`, {
        id,
        from,
        to,
      });
    }
    return this.#changes.diff(id, from, to);
  }

  async listProjects(): Promise<ProjectSummary[]> {
    await expireExpiredLeases(this.#changes);
    return this.#changes.readOnly(async (db, now) => {
      const rows = await db.all<{
        concept_id: string;
        title: string | null;
        description: string | null;
        state: "active" | "done" | "archived";
        owner: string | null;
        kinds: string;
        updated_at: string;
      }>(
        `SELECT p.concept_id, c.title, c.description, p.state, p.owner, p.kinds, c.updated_at
         FROM projects p
         JOIN concepts c ON c.id = p.concept_id
         WHERE c.status <> 'draft'
         ORDER BY CASE p.state WHEN 'active' THEN 0 WHEN 'done' THEN 1 ELSE 2 END, c.updated_at DESC, p.concept_id ASC`,
      );
      const taskRows = await db.all<{
        project_id: string;
        state: TaskStateName;
        lease_until: string | null;
      }>(
        `SELECT t.project_id, t.state, t.lease_until
         FROM tasks t
         JOIN concepts c ON c.id = t.concept_id
         WHERE t.project_id IS NOT NULL AND c.status <> 'draft'`,
      );

      const countsByProject = new Map<string, ProjectTaskCounts>();
      for (const t of taskRows) {
        let counts = countsByProject.get(t.project_id);
        if (!counts) {
          counts = { open: 0, claimed: 0, blocked: 0, done: 0, cancelled: 0, total: 0 };
          countsByProject.set(t.project_id, counts);
        }
        const effective: TaskStateName =
          t.state === "claimed" && !leaseLive(t, now) ? "open" : t.state;
        counts[effective]++;
        counts.total++;
      }

      return rows.map((row) => {
        const summary: ProjectSummary = {
          id: row.concept_id,
          state: row.state,
          kinds: JSON.parse(row.kinds) as string[],
          updated_at: row.updated_at,
          task_counts: countsByProject.get(row.concept_id) ?? {
            open: 0,
            claimed: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            total: 0,
          },
        };
        if (row.title !== null) summary.title = row.title;
        if (row.description !== null) summary.description = row.description;
        if (row.owner !== null) summary.owner = row.owner;
        return summary;
      });
    });
  }

  async listTasks(query: ListTasksQuery = {}): Promise<TaskListItem[]> {
    await expireExpiredLeases(this.#changes);
    return this.#changes.readOnly(async (db, now) => {
      const clauses: string[] = ["c.status <> 'draft'"];
      const params: SqlValue[] = [];
      if (query.project !== undefined) {
        clauses.push("t.project_id = ?");
        params.push(query.project);
      }
      if (query.assignee !== undefined) {
        clauses.push("t.assignee = ?");
        params.push(query.assignee);
      }
      if (query.kind !== undefined) {
        clauses.push("t.kind = ?");
        params.push(query.kind);
      }
      if (query.parent !== undefined) {
        clauses.push("t.parent_id = ?");
        params.push(query.parent);
      }
      if (query.blocks !== undefined) {
        clauses.push("t.blocks = ?");
        params.push(query.blocks);
      }
      const where = `WHERE ${clauses.join(" AND ")}`;
      const limit = Math.min(Math.max(Math.trunc(query.limit ?? 100), 1), 500);

      const rows = await db.all<
        TaskRow & {
          title: string | null;
          body: string;
          updated_at: string;
        }
      >(
        `SELECT t.*, c.title, c.body, c.updated_at
         FROM tasks t
         JOIN concepts c ON c.id = t.concept_id
         ${where}
         ORDER BY t.priority ASC, t.due_at IS NULL ASC, t.due_at ASC, c.updated_at DESC, t.concept_id ASC`,
        params,
      );

      const effectiveRows = rows
        .map((row) => {
          const live = leaseLive(row, now);
          const effectiveState: TaskStateName =
            row.state === "claimed" && !live ? "open" : row.state;
          return { row, live, effectiveState };
        })
        .filter((item) => query.state === undefined || item.effectiveState === query.state)
        .slice(0, limit);

      if (effectiveRows.length === 0) return [];

      const ids = effectiveRows.map((item) => item.row.concept_id);
      const placeholders = ids.map(() => "?").join(", ");

      const depRows = await db.all<{ task_id: string; depends_on: string }>(
        `SELECT td.task_id, td.depends_on
         FROM task_deps td
         JOIN concepts c ON c.id = td.depends_on
         WHERE td.task_id IN (${placeholders}) AND c.status <> 'draft'
         ORDER BY td.depends_on`,
        ids,
      );
      const depsByTask = new Map<string, string[]>();
      for (const d of depRows) {
        let list = depsByTask.get(d.task_id);
        if (!list) {
          list = [];
          depsByTask.set(d.task_id, list);
        }
        list.push(d.depends_on);
      }

      const childRows = await db.all<{
        parent_id: string;
        state: TaskStateName;
        lease_until: string | null;
      }>(
        `SELECT t.parent_id, t.state, t.lease_until
         FROM tasks t
         JOIN concepts c ON c.id = t.concept_id
         WHERE t.parent_id IN (${placeholders}) AND c.status <> 'draft'`,
        ids,
      );
      const childStatesByParent = new Map<string, TaskStateName[]>();
      for (const c of childRows) {
        let list = childStatesByParent.get(c.parent_id);
        if (!list) {
          list = [];
          childStatesByParent.set(c.parent_id, list);
        }
        list.push(c.state === "claimed" && !leaseLive(c, now) ? "open" : c.state);
      }

      return effectiveRows.map(({ row, live, effectiveState }) => {
        const item: TaskListItem = {
          id: row.concept_id,
          body: row.body,
          state: effectiveState,
          kind: row.kind,
          created_by: row.created_by,
          depends_on: depsByTask.get(row.concept_id) ?? [],
          priority: row.priority,
          ready: row.ready === 1,
          updated_at: row.updated_at,
        };
        if (row.title !== null) item.title = row.title;
        if (row.assignee !== null) item.assignee = row.assignee;
        if (row.project_id !== null) item.project = row.project_id;
        if (row.parent_id !== null) item.parent = row.parent_id;
        if (row.blocks !== null) item.blocks = row.blocks;
        if (row.due_at !== null) item.due = row.due_at;
        if (live && row.lease_owner !== null) item.lease_owner = row.lease_owner;
        if (live && row.lease_until !== null) item.lease_until = row.lease_until;
        if (row.result !== null) item.result = row.result;
        const childStates = childStatesByParent.get(row.concept_id);
        if (childStates) {
          const rollup = computeTaskRollup(childStates);
          if (rollup) item.children = rollup;
        }
        return item;
      });
    });
  }

  async listChangesPage(
    query: ListChangesQuery = {},
  ): Promise<{ changes: ChangeSummary[]; next_cursor?: string }> {
    const clauses: string[] = [PUBLIC_CHANGE_EXISTS_SQL];
    const params: (string | number)[] = [];
    if (query.actor !== undefined) {
      clauses.push("ch.actor = ?");
      params.push(query.actor);
    }
    if (query.kind !== undefined) {
      clauses.push("ch.kind = ?");
      params.push(query.kind);
    }
    if (query.before !== undefined) {
      const trimmed = query.before.trim();
      const parsed =
        parseChangeId(trimmed) ??
        (/^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : undefined);
      if (parsed === undefined || !Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new LoredeskError(
          "INVALID_ID",
          `Invalid 'before' cursor '${query.before}'; expected c-<n> or positive integer`,
          { before: query.before },
        );
      }
      clauses.push("ch.id < ?");
      params.push(parsed);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);
    params.push(limit + 1);
    const rows = await this.#storage.all<{
      id: number;
      at: string;
      actor: string | null;
      kind: ChangeKind;
      message: string | null;
      reverts: number | null;
    }>(
      `SELECT ch.id, ch.at, ch.actor, ch.kind, ch.message, ch.reverts
       FROM changes ch ${where} ORDER BY ch.id DESC LIMIT ?`,
      params,
    );
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const changes = pageRows.map((row) => {
      const summary: ChangeSummary = {
        id: formatChangeId(row.id),
        at: row.at,
        kind: row.kind,
      };
      if (row.actor !== null) summary.actor = row.actor;
      if (row.message !== null) summary.message = row.message;
      if (row.reverts !== null) summary.reverts = formatChangeId(row.reverts);
      return summary;
    });
    const last = changes[changes.length - 1];
    if (hasMore && last !== undefined) {
      return { changes, next_cursor: last.id };
    }
    return { changes };
  }

  async listEvents(query: ListEventsQuery = {}): Promise<EventItem[]> {
    const clauses: string[] = [
      "NOT (e.kind = 'concept.written' AND json_extract(e.payload, '$.status') = 'draft')",
      "NOT (e.kind = 'concept.status_changed' AND json_extract(e.payload, '$.to') = 'draft')",
      `(e.concept_id IS NULL OR ${CONCEPT_HAS_PUBLIC_REVISION_SQL})`,
    ];
    const params: (string | number)[] = [];
    if (query.concept_id !== undefined) {
      clauses.push("e.concept_id = ?");
      params.push(query.concept_id);
    }
    if (query.kind !== undefined) {
      clauses.push("e.kind = ?");
      params.push(query.kind);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);
    // Over-fetch slightly in case some change.reverted rows only referenced drafts.
    params.push(Math.min(limit * 2, 400));
    const rows = await this.#storage.all<{
      seq: number;
      at: string;
      actor: string | null;
      kind: string;
      concept_id: string | null;
      payload: string;
    }>(
      `SELECT e.seq, e.at, e.actor, e.kind, e.concept_id, e.payload
       FROM events e ${where} ORDER BY e.seq DESC LIMIT ?`,
      params,
    );

    const out: EventItem[] = [];
    for (const row of rows) {
      if (out.length >= limit) break;
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      if (row.kind === "change.reverted" && Array.isArray(payload.concepts)) {
        const publicIds: string[] = [];
        for (const cid of payload.concepts) {
          if (typeof cid !== "string") continue;
          const visible = await this.#storage.get<{ x: number }>(
            `SELECT 1 AS x FROM concept_revisions
             WHERE concept_id = ? AND snapshot IS NOT NULL
               AND COALESCE(json_extract(snapshot, '$.status'), 'published') <> 'draft'
             LIMIT 1`,
            [cid],
          );
          if (visible) publicIds.push(cid);
        }
        if (publicIds.length === 0) continue;
        payload.concepts = publicIds;
      }
      const item: EventItem = {
        seq: row.seq,
        at: row.at,
        kind: row.kind,
        payload,
      };
      if (row.actor !== null) item.actor = row.actor;
      if (row.concept_id !== null) item.concept_id = row.concept_id;
      out.push(item);
    }
    return out;
  }

  async listActors(): Promise<PublicActorSummary[]> {
    return this.#storage.all<PublicActorSummary>("SELECT id, name FROM actors ORDER BY id");
  }

  async getGraph(query: GraphQuery = {}): Promise<GraphResult> {
    return this.#graph.getGraph(query, { excludeDrafts: true });
  }
}
