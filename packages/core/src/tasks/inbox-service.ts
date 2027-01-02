import {
  ACL_SQL_MAX_RULES,
  type AclView,
  type AclVisibility,
  aclReadableConceptSql,
  canReadTask,
  classifyChangesForAcl,
  createEventAclContext,
  type EventAclContext,
  hasReadRestrictions,
  loadCurrentAclVisibility,
  summarizeVisibleConcepts,
} from "../acl/index.js";
import type { Clock } from "../clock.js";
import { ChangeService } from "../concepts/change-service.js";
import { leaseLive } from "../concepts/structured.js";
import type { ConceptStatus } from "../frontmatter.js";
import { formatChangeId, parseActorId } from "../ids.js";
import { evaluateConceptRanking, type PartialRankingWeights } from "../search/ranking.js";
import { computeOrientSleepBriefInTx, type OrientSleepBrief } from "../sleep/review.js";
import { jsonExtractText, likeInsensitive, stringPosition } from "../storage/dialect.js";
import type { SqlValue, Storage } from "../storage/types.js";
import { expireExpiredLeases } from "./lifecycle.js";
import type { TaskStateName } from "./types.js";

export const DEFAULT_INBOX_LIMIT = 50;
export const MAX_INBOX_LIMIT = 200;
export const RECENT_CHANGES = 10;
export const ORIENT_KEY_CONCEPTS_LIMIT = 10;

export interface InboxInput {
  /** Cursor from orient or a previous inbox call; events after it are returned. */
  since?: number;
  limit?: number;
}

export interface InboxEvent {
  seq: number;
  at: string;
  kind: string;
  concept_id: string;
  /** "system" for changes nobody made, such as lease expiry. */
  actor: string;
  summary: string;
}

export interface InboxResult {
  events: InboxEvent[];
  next_cursor: number;
}

export interface TaskSummary {
  id: string;
  title?: string;
  state: TaskStateName;
  kind: string;
  priority: number;
  ready: boolean;
  project?: string;
  due?: string;
  lease_until?: string;
}

export interface BlockerSummary {
  id: string;
  title?: string;
  state: TaskStateName;
  assignee?: string;
  claimed_by?: string;
}

export interface WaitingOnTask extends TaskSummary {
  blockers: BlockerSummary[];
}

export interface OrientSection {
  path: string;
  concepts: number;
  description?: string;
}

export interface OrientGettingStartedNextStep {
  id: "connect_agent" | "import_docs";
  label: string;
  command: string;
  hint: string;
}

export interface OrientGettingStarted {
  connected_agents: number;
  connected_agent_ids: string[];
  imported_docs: number;
  total_concepts: number;
  open_blockers: number;
  steps: {
    connect_agent: boolean;
    import_docs: boolean;
  };
  next_step: OrientGettingStartedNextStep;
}

export interface OrientKeyConcept {
  id: string;
  type: string;
  title?: string;
  updated_at: string;
  score: number;
  stale: boolean;
  needs_confirmation: boolean;
  verified_at?: string;
}

export interface OrientArchivedSection {
  path: string;
  concepts: number;
}

export interface OrientResult {
  actor: string;
  sections: OrientSection[];
  my_open_tasks: TaskSummary[];
  waiting_on: WaitingOnTask[];
  inbox_cursor: number;
  recent_changes: { id: string; title: string; at: string; author: string }[];
  key_concepts?: OrientKeyConcept[];
  getting_started?: OrientGettingStarted;
  sleep_brief?: OrientSleepBrief;
  concept_types?: string[];
  archived_sections?: OrientArchivedSection[];
}

interface EventRow {
  seq: number;
  at: string;
  actor: string | null;
  kind: string;
  concept_id: string | null;
  payload: string;
  title: string | null;
}

interface BlockerRow {
  blocked_id: string;
  concept_id: string;
  title: string | null;
  state: TaskStateName;
  project_id: string | null;
  assignee: string | null;
  lease_owner: string | null;
  lease_until: string | null;
  priority: number;
  due_at: string | null;
  created_at: string;
}

function hasImportProvenance(rawExtra: string): boolean {
  if (!rawExtra || rawExtra === "{}") return false;
  try {
    const parsed = JSON.parse(rawExtra) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const provenance = (parsed as Record<string, unknown>).provenance;
    if (provenance === null || typeof provenance !== "object" || Array.isArray(provenance)) {
      return false;
    }
    const prov = provenance as Record<string, unknown>;
    return (
      (typeof prov.source_type === "string" && prov.source_type.trim() !== "") ||
      (typeof prov.imported_at === "string" && prov.imported_at.trim() !== "")
    );
  } catch {
    return false;
  }
}

async function computeGettingStarted(
  tx: Storage,
  openBlockers: number,
  visibility: AclVisibility | undefined,
): Promise<OrientGettingStarted | undefined> {
  const agentRows = await tx.all<{ id: string }>(
    "SELECT id FROM actors WHERE kind = 'agent' ORDER BY created_at ASC, id ASC",
  );
  const connected_agents = agentRows.length;
  const connected_agent_ids = agentRows.slice(0, 6).map((r) => r.id);

  const knowledgeRows = await tx.all<{ id: string; extra: string }>(
    "SELECT id, extra FROM concepts WHERE status <> 'archived' AND type NOT IN ('Task', 'Project')",
  );
  let total_concepts = 0;
  let imported_docs = 0;
  for (const row of knowledgeRows) {
    if (visibility && !visibility.canReadId(row.id)) continue;
    total_concepts += 1;
    if (hasImportProvenance(row.extra)) {
      imported_docs += 1;
    }
  }

  // Zero-noise rule: omit getting_started completely on mature desks.
  if (connected_agents > 0 && total_concepts > 0) {
    return undefined;
  }

  const next_step: OrientGettingStartedNextStep =
    connected_agents === 0
      ? {
          id: "connect_agent",
          label: "Connect local AI agents",
          command: "npx loredesk connect",
          hint: "Auto-detects Claude Code, Cursor, Codex, and Gemini CLI.",
        }
      : {
          id: "import_docs",
          label: "Import existing docs or repo rules",
          command: "npx loredesk import --from markdown ./docs",
          hint: "Import Markdown docs, CLAUDE.md (--from agents-md), or GitHub issues, or call write_concept.",
        };

  return {
    connected_agents,
    connected_agent_ids,
    imported_docs,
    total_concepts,
    open_blockers: openBlockers,
    steps: {
      connect_agent: connected_agents > 0,
      import_docs: total_concepts > 0,
    },
    next_step,
  };
}

function compareBlockerRows(a: BlockerRow, b: BlockerRow): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  const aDueNull = a.due_at === null ? 1 : 0;
  const bDueNull = b.due_at === null ? 1 : 0;
  if (aDueNull !== bDueNull) return aDueNull - bDueNull;
  if (a.due_at !== null && b.due_at !== null && a.due_at !== b.due_at) {
    return a.due_at < b.due_at ? -1 : 1;
  }
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.concept_id < b.concept_id ? -1 : a.concept_id > b.concept_id ? 1 : 0;
}

function quote(text: unknown, max = 80): string {
  const s = String(text).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** One line a model can read without opening the task. */
export function summarizeEvent(
  row: Pick<EventRow, "kind" | "actor" | "payload" | "title">,
): string {
  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  const title = quote(payload.title ?? row.title ?? "untitled task");
  const who = row.actor ?? "system";
  switch (row.kind) {
    case "task.created":
      return `${who} created "${title}"`;
    case "task.assigned":
      return `"${title}" assigned to ${String(payload.assignee)}`;
    case "task.claimed":
      return `${who} claimed "${title}"`;
    case "task.released":
      return `${who} released "${title}"`;
    case "task.reopened":
      return payload.auto === true
        ? typeof payload.by === "string"
          ? `"${title}" was reopened: ${payload.by} is active`
          : `"${title}" was reopened`
        : `${who} reopened "${title}"`;
    case "task.handed_off":
      return `${who} handed off "${title}" from ${String(payload.from_actor ?? "unassigned")} to ${String(payload.to_actor ?? "unknown")}`;
    case "task.blocked":
      return typeof payload.by === "string"
        ? `"${title}" is blocked, waiting for ${payload.by}`
        : `"${title}" is blocked`;
    case "task.unblocked":
      return typeof payload.by === "string"
        ? `"${title}" is open again: ${payload.by} is finished`
        : `"${title}" is open again`;
    case "task.commented":
      return `${who} commented on "${title}": ${quote(payload.comment)}`;
    case "task.ready":
      return `"${title}" is ready: its dependencies are finished`;
    case "task.done":
      return payload.auto === true
        ? `"${title}" is done: all its children are finished`
        : `${who} finished "${title}": ${quote(payload.result)}`;
    case "task.done_proposed":
      return `${String(payload.proposed_by ?? who)} proposed completing "${title}": ${quote(payload.result)}`;
    case "task.closure_approved":
      return `${String(payload.approved_by ?? who)} approved closure proposal for "${title}": ${quote(payload.result)}`;
    case "task.closure_dismissed":
      return typeof payload.reason === "string"
        ? `${String(payload.dismissed_by ?? who)} dismissed closure proposal for "${title}": ${quote(payload.reason)}`
        : `${String(payload.dismissed_by ?? who)} dismissed closure proposal for "${title}"`;
    case "task.cancelled":
      return `${who} cancelled "${title}"`;
    case "task.reordered":
      return `${who} reordered "${title}"`;
    case "task.remind":
      return `Reminder for "${title}" (${String(payload.remind_at ?? "")})`;
    case "task.due":
      return `"${title}" is due (${String(payload.due ?? "")})`;
    case "task.recurred": {
      const when =
        typeof payload.due === "string"
          ? ` (due ${payload.due})`
          : typeof payload.remind_at === "string"
            ? ` (remind_at ${payload.remind_at})`
            : "";
      return typeof payload.previous === "string"
        ? `"${title}" recurred from ${payload.previous}${when}`
        : `"${title}" recurred${when}`;
    }
    case "lease.expired":
      return `The lease of ${String(payload.owner)} on "${title}" expired`;
    case "sleep.due": {
      const reason =
        payload.reason === "every" || payload.reason === "after" ? payload.reason : "trigger";
      const changesSince = typeof payload.changes_since === "number" ? payload.changes_since : 0;
      const changeWord = changesSince === 1 ? "change" : "changes";
      const sinceText =
        typeof payload.last_sleep_at === "string"
          ? `since the last sleep at ${payload.last_sleep_at}`
          : "since the desk was created, with no sleep yet";
      return `Sleep is due (${reason}: ${changesSince} ${changeWord} ${sinceText})`;
    }
    default:
      return `${row.kind} on "${title}"`;
  }
}

async function findVisibleEventsHead(tx: Storage, eventCtx: EventAclContext): Promise<number> {
  const batchSize = 50;
  let cursorSeq: number | undefined;
  while (true) {
    const rows =
      cursorSeq === undefined
        ? await tx.all<{
            seq: number;
            kind: string;
            concept_id: string | null;
            payload: string;
          }>("SELECT seq, kind, concept_id, payload FROM events ORDER BY seq DESC LIMIT ?", [
            batchSize,
          ])
        : await tx.all<{
            seq: number;
            kind: string;
            concept_id: string | null;
            payload: string;
          }>(
            "SELECT seq, kind, concept_id, payload FROM events WHERE seq < ? ORDER BY seq DESC LIMIT ?",
            [cursorSeq, batchSize],
          );
    if (rows.length === 0) return 0;
    for (const row of rows) {
      const rawPayload = JSON.parse(row.payload) as Record<string, unknown>;
      const sanitized = await eventCtx.sanitizeEventPayload(row.kind, row.concept_id, rawPayload);
      if (sanitized !== undefined) return row.seq;
    }
    if (rows.length < batchSize) return 0;
    const last = rows[rows.length - 1];
    if (!last) return 0;
    cursorSeq = last.seq;
  }
}

function parseTagsJson(raw: string | null | undefined): string[] {
  if (!raw || raw === "[]") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function parseExtraJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || raw === "{}") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

interface KeyConceptRow {
  id: string;
  type: string;
  title: string | null;
  status: ConceptStatus;
  author: string | null;
  tags: string;
  extra: string;
  updated_at: string;
  salience: number | null;
  reads: number | null;
  last_read_at: string | null;
  inbound_links?: number | string | null;
  outbound_links?: number | string | null;
}

async function computeKeyConcepts(
  tx: Storage,
  now: string,
  acl: AclView | null,
  visibility: AclVisibility | undefined,
  rankingWeights: PartialRankingWeights | undefined,
): Promise<OrientKeyConcept[]> {
  const useSqlAcl = acl === null || acl.rules.length <= ACL_SQL_MAX_RULES;
  let rows: KeyConceptRow[];
  let jsLinkCounts: Map<string, number> | undefined;

  if (acl === null) {
    rows = await tx.all<KeyConceptRow>(
      `SELECT c.id, c.type, c.title, c.status, c.author, c.tags, c.extra, c.updated_at,
              s.salience, s.reads, s.last_read_at,
              (SELECT COUNT(*) FROM links l WHERE l.dst = c.id AND l.src <> c.id) AS inbound_links,
              (SELECT COUNT(*) FROM links l WHERE l.src = c.id AND l.dst <> c.id) AS outbound_links
       FROM concepts c
       LEFT JOIN concept_stats s ON s.concept_id = c.id
       WHERE c.status <> 'archived' AND c.type NOT IN ('Task', 'Project')`,
    );
  } else if (useSqlAcl) {
    const conceptAclSql = aclReadableConceptSql(acl, "c.id");
    const srcAclSql = aclReadableConceptSql(acl, "l.src");
    const dstAclSql = aclReadableConceptSql(acl, "l.dst");
    const params: SqlValue[] = [...srcAclSql.params, ...dstAclSql.params, ...conceptAclSql.params];
    rows = await tx.all<KeyConceptRow>(
      `SELECT c.id, c.type, c.title, c.status, c.author, c.tags, c.extra, c.updated_at,
              s.salience, s.reads, s.last_read_at,
              (SELECT COUNT(*) FROM links l WHERE l.dst = c.id AND l.src <> c.id AND (${srcAclSql.sql})) AS inbound_links,
              (SELECT COUNT(*) FROM links l WHERE l.src = c.id AND l.dst <> c.id AND (${dstAclSql.sql})) AS outbound_links
       FROM concepts c
       LEFT JOIN concept_stats s ON s.concept_id = c.id
       WHERE c.status <> 'archived' AND c.type NOT IN ('Task', 'Project')
         AND (${conceptAclSql.sql})`,
      params,
    );
  } else {
    const [rawRows, linkRows] = await Promise.all([
      tx.all<KeyConceptRow>(
        `SELECT c.id, c.type, c.title, c.status, c.author, c.tags, c.extra, c.updated_at,
                s.salience, s.reads, s.last_read_at
         FROM concepts c
         LEFT JOIN concept_stats s ON s.concept_id = c.id
         WHERE c.status <> 'archived' AND c.type NOT IN ('Task', 'Project')`,
      ),
      tx.all<{ src: string; dst: string }>("SELECT src, dst FROM links WHERE src <> dst"),
    ]);
    rows = rawRows;
    jsLinkCounts = new Map<string, number>();
    const visibleIds = new Set<string>();
    for (const row of rows) {
      if (!visibility || visibility.canReadId(row.id)) {
        visibleIds.add(row.id);
      }
    }
    for (const link of linkRows) {
      if (visibleIds.has(link.dst) && (!visibility || visibility.canReadId(link.src))) {
        jsLinkCounts.set(link.dst, (jsLinkCounts.get(link.dst) ?? 0) + 1);
      }
      if (visibleIds.has(link.src) && (!visibility || visibility.canReadId(link.dst))) {
        jsLinkCounts.set(link.src, (jsLinkCounts.get(link.src) ?? 0) + 1);
      }
    }
  }

  const scored: { item: OrientKeyConcept; signalScore: number }[] = [];
  for (const row of rows) {
    if (visibility && !visibility.canReadId(row.id)) continue;
    const linkCount =
      jsLinkCounts !== undefined
        ? (jsLinkCounts.get(row.id) ?? 0)
        : Number(row.inbound_links ?? 0) + Number(row.outbound_links ?? 0);
    const evaluation = evaluateConceptRanking(
      {
        type: row.type,
        status: row.status,
        author: row.author,
        tags: parseTagsJson(row.tags),
        extra: parseExtraJson(row.extra),
        updatedAt: row.updated_at,
        salience: row.salience,
        reads: row.reads,
        lastReadAt: row.last_read_at,
        linkCount,
        now,
      },
      rankingWeights,
    );
    const item: OrientKeyConcept = {
      id: row.id,
      type: row.type,
      updated_at: row.updated_at,
      score: Math.round(evaluation.signalScore * 1e6) / 1e6,
      stale: evaluation.stale,
      needs_confirmation: evaluation.needs_confirmation,
    };
    if (row.title !== null) item.title = row.title;
    if (evaluation.verified_at !== undefined) item.verified_at = evaluation.verified_at;
    scored.push({ item, signalScore: evaluation.signalScore });
  }

  scored.sort((a, b) => {
    if (b.signalScore !== a.signalScore) return b.signalScore - a.signalScore;
    if (b.item.updated_at !== a.item.updated_at) {
      return a.item.updated_at < b.item.updated_at ? 1 : -1;
    }
    return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
  });

  return scored.slice(0, ORIENT_KEY_CONCEPTS_LIMIT).map((entry) => entry.item);
}

/**
 * inbox and orient: read views over events, tasks and concepts.
 */
export class InboxService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #changes: ChangeService;
  readonly #rankingWeights?: PartialRankingWeights;

  constructor(options: {
    storage: Storage;
    clock: Clock;
    changes?: ChangeService;
    rankingWeights?: PartialRankingWeights;
  }) {
    this.#storage = options.storage;
    this.#clock = options.clock;
    this.#changes =
      options.changes ?? new ChangeService({ storage: options.storage, clock: options.clock });
    if (options.rankingWeights !== undefined) {
      this.#rankingWeights = options.rankingWeights;
    }
  }

  /**
   * Events relevant to the actor: tasks assigned to them, tasks they hold by a
   * live lease (including events that happened while they held the lease), tasks
   * they created, tasks they blocked on (they created a task that blocks it),
   * comments on any of these, and expiry of their own leases.
   */
  async inbox(
    actor: string,
    input: InboxInput = {},
    options: { acl?: AclView | null } = {},
  ): Promise<InboxResult> {
    parseActorId(actor);
    await expireExpiredLeases(this.#changes);
    const now = this.#clock.now();
    const since = Math.max(0, Math.trunc(input.since ?? 0));
    const limit = Math.min(
      Math.max(Math.trunc(input.limit ?? DEFAULT_INBOX_LIMIT), 1),
      MAX_INBOX_LIMIT,
    );
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    return this.#storage.transaction(async (tx) => {
      const isSleeper =
        (await tx.get<{ role: string }>(
          "SELECT role FROM actor_roles WHERE actor = ? AND role = 'sleeper'",
          [actor],
        )) !== undefined;

      if (acl === null) {
        const head =
          (await tx.get<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events"))?.seq ?? 0;
        // ASSUMPTION: relevance is judged against the current tasks table plus the
        // event-time lease holder (e.lease_owner), your own actions are not echoed
        // back (except `task.recurred`, which notifies the new occurrence's assignee/creator
        // even when they completed the previous occurrence), and events with no task
        // (concept.written…) are left out — except `sleep.due`, which is delivered to
        // actors holding the `sleeper` role.
        const sleeperClause = isSleeper ? "OR e.kind = 'sleep.due'" : "";
        const taskKindLike = likeInsensitive(tx.dialect, "e.kind", "'task.%'");
        const payloadOwner = jsonExtractText(tx.dialect, "e.payload", "owner");
        const rows = await tx.all<EventRow>(
          `SELECT e.seq, e.at, e.actor, e.kind, e.concept_id, e.payload, c.title
           FROM events e
           LEFT JOIN tasks t ON t.concept_id = e.concept_id
           LEFT JOIN concepts c ON c.id = e.concept_id
           WHERE e.seq > ? AND e.seq <= ?
             AND (
               (
                 t.concept_id IS NOT NULL
                 AND (${taskKindLike} OR e.kind = 'lease.expired')
                 AND (e.actor IS NULL OR e.actor <> ? OR e.kind = 'task.recurred')
                 AND (t.assignee = ? OR t.created_by = ?
                      OR (t.state = 'claimed' AND t.lease_owner = ? AND t.lease_until IS NOT NULL AND t.lease_until > ?)
                      OR e.lease_owner = ?
                      OR EXISTS (SELECT 1 FROM tasks b WHERE b.blocks = t.concept_id AND b.created_by = ?)
                      OR (e.kind = 'lease.expired' AND ${payloadOwner} = ?))
               )
               ${sleeperClause}
             )
           ORDER BY e.seq LIMIT ?`,
          [since, head, actor, actor, actor, actor, now, actor, actor, actor, limit],
        );
        const events = rows.map((row) => ({
          seq: row.seq,
          at: row.at,
          kind: row.kind,
          concept_id: row.concept_id ?? "",
          actor: row.actor ?? "system",
          summary: summarizeEvent(row),
        }));
        const last = rows.at(-1);
        // A full page stops at its last event; otherwise everything up to head was scanned.
        const next_cursor = rows.length === limit && last ? last.seq : Math.max(head, since);
        return { events, next_cursor };
      }

      const eventCtx = await createEventAclContext(tx, acl);
      const visibleHead = await findVisibleEventsHead(tx, eventCtx);
      const myBlockers = await tx.all<{
        concept_id: string;
        project_id: string | null;
        blocks: string;
      }>(
        "SELECT concept_id, project_id, blocks FROM tasks WHERE created_by = ? AND blocks IS NOT NULL",
        [actor],
      );
      const blockedByMyVisibleTask = new Set<string>();
      for (const b of myBlockers) {
        if (canReadTask(acl, b.concept_id, b.project_id)) {
          blockedByMyVisibleTask.add(b.blocks);
        }
      }

      const sleeperClause = isSleeper ? "OR e.kind = 'sleep.due'" : "";
      const taskKindLike = likeInsensitive(tx.dialect, "e.kind", "'task.%'");
      const candidateRows = await tx.all<
        EventRow & {
          task_id: string | null;
          project_id: string | null;
          assignee: string | null;
          created_by: string | null;
          task_state: TaskStateName | null;
          task_lease_owner: string | null;
          task_lease_until: string | null;
          event_lease_owner: string | null;
        }
      >(
        `SELECT e.seq, e.at, e.actor, e.kind, e.concept_id, e.payload, c.title,
                t.concept_id AS task_id, t.project_id, t.assignee, t.created_by,
                t.state AS task_state, t.lease_owner AS task_lease_owner,
                t.lease_until AS task_lease_until, e.lease_owner AS event_lease_owner
         FROM events e
         LEFT JOIN tasks t ON t.concept_id = e.concept_id
         LEFT JOIN concepts c ON c.id = e.concept_id
         WHERE e.seq > ? AND e.seq <= ?
           AND (
             (t.concept_id IS NOT NULL AND (${taskKindLike} OR e.kind = 'lease.expired'))
             ${sleeperClause}
           )
         ORDER BY e.seq ASC`,
        [since, visibleHead],
      );

      const events: InboxEvent[] = [];
      for (const row of candidateRows) {
        if (events.length >= limit) break;
        const rawPayload = JSON.parse(row.payload) as Record<string, unknown>;
        if (row.kind === "sleep.due") {
          if (!isSleeper) continue;
          events.push({
            seq: row.seq,
            at: row.at,
            kind: row.kind,
            concept_id: row.concept_id ?? "",
            actor: row.actor ?? "system",
            summary: summarizeEvent(row),
          });
          continue;
        }
        if (row.task_id === null || row.concept_id === null) continue;
        if (!canReadTask(acl, row.concept_id, row.project_id)) continue;
        if (row.actor !== null && row.actor === actor && row.kind !== "task.recurred") continue;
        const liveLease =
          row.task_state === "claimed" &&
          row.task_lease_owner === actor &&
          row.task_lease_until !== null &&
          row.task_lease_until > now;
        const relevant =
          row.assignee === actor ||
          row.created_by === actor ||
          liveLease ||
          row.event_lease_owner === actor ||
          blockedByMyVisibleTask.has(row.concept_id) ||
          (row.kind === "lease.expired" && rawPayload.owner === actor);
        if (!relevant) continue;

        const cleanPayload = await eventCtx.sanitizeEventPayload(
          row.kind,
          row.concept_id,
          rawPayload,
        );
        if (cleanPayload === undefined) continue;
        events.push({
          seq: row.seq,
          at: row.at,
          kind: row.kind,
          concept_id: row.concept_id,
          actor: row.actor ?? "system",
          summary: summarizeEvent({
            kind: row.kind,
            actor: row.actor,
            payload: JSON.stringify(cleanPayload),
            title: row.title,
          }),
        });
      }

      const last = events.at(-1);
      const next_cursor = events.length === limit && last ? last.seq : Math.max(visibleHead, since);
      return { events, next_cursor };
    });
  }

  async orient(
    actor: string,
    options: { acl?: AclView | null; sleeperConfigured?: boolean; includeTypes?: boolean } = {},
  ): Promise<OrientResult> {
    parseActorId(actor);
    await expireExpiredLeases(this.#changes);
    const now = this.#clock.now();
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    const includeTypes = options.includeTypes === true;
    return this.#storage.transaction(async (tx) => {
      const visibility = acl ? await loadCurrentAclVisibility(tx, acl) : undefined;
      // Every folder prefix (top-level and nested) containing non-archived concepts,
      // with subtree concept counts (excluding archived) and stored section descriptions.
      const conceptRows = await tx.all<{ id: string }>(
        `SELECT id FROM concepts WHERE ${stringPosition(tx.dialect, "id", "'/'")} > 0 AND status <> 'archived'`,
      );
      const sectionCounts = new Map<string, number>();
      for (const { id } of conceptRows) {
        if (visibility && !visibility.canReadId(id)) continue;
        let idx = id.indexOf("/");
        while (idx !== -1) {
          const prefix = id.slice(0, idx);
          sectionCounts.set(prefix, (sectionCounts.get(prefix) ?? 0) + 1);
          idx = id.indexOf("/", idx + 1);
        }
      }
      const descRows = await tx.all<{ path: string; description: string }>(
        "SELECT path, description FROM sections",
      );
      const descByPath = new Map<string, string>();
      for (const row of descRows) {
        if (row.description.trim() !== "") descByPath.set(row.path, row.description);
      }
      const sections: OrientSection[] = [...sectionCounts.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([path, concepts]) => {
          const section: OrientSection = { path, concepts };
          const description = descByPath.get(path);
          if (description !== undefined) section.description = description;
          return section;
        });

      let conceptTypes: string[] | undefined;
      let archivedSections: OrientArchivedSection[] | undefined;
      if (includeTypes) {
        const typeSet = new Set<string>();
        if (visibility) {
          const allConceptTypes = await tx.all<{ id: string; type: string }>(
            "SELECT id, type FROM concepts",
          );
          for (const row of allConceptTypes) {
            if (!visibility.canReadId(row.id)) continue;
            if (row.type !== "") typeSet.add(row.type);
          }
        } else {
          const distinctTypes = await tx.all<{ type: string }>(
            "SELECT DISTINCT type FROM concepts",
          );
          for (const row of distinctTypes) {
            if (row.type !== "") typeSet.add(row.type);
          }
        }
        conceptTypes = [...typeSet].sort(
          (a, b) =>
            a.localeCompare(b, "en", { sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0),
        );

        const archivedRows = await tx.all<{ id: string }>(
          `SELECT id FROM concepts WHERE ${stringPosition(tx.dialect, "id", "'/'")} > 0 AND status = 'archived'`,
        );
        const archivedCounts = new Map<string, number>();
        for (const { id } of archivedRows) {
          if (visibility && !visibility.canReadId(id)) continue;
          let idx = id.indexOf("/");
          while (idx !== -1) {
            const prefix = id.slice(0, idx);
            archivedCounts.set(prefix, (archivedCounts.get(prefix) ?? 0) + 1);
            idx = id.indexOf("/", idx + 1);
          }
        }
        archivedSections = [...archivedCounts.entries()]
          .filter(([path]) => !sectionCounts.has(path))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([path, concepts]) => ({ path, concepts }));
      }
      const tasks = await tx.all<{
        concept_id: string;
        title: string | null;
        state: TaskStateName;
        kind: string;
        priority: number;
        ready: number;
        project_id: string | null;
        due_at: string | null;
        assignee: string | null;
        lease_owner: string | null;
        lease_until: string | null;
      }>(
        `SELECT t.concept_id, c.title, t.state, t.kind, t.priority, t.ready, t.project_id, t.due_at,
                t.assignee, t.lease_owner, t.lease_until
         FROM tasks t JOIN concepts c ON c.id = t.concept_id
         WHERE (t.assignee = ? AND t.state IN ('open', 'claimed'))
            OR (t.state = 'claimed' AND t.lease_owner = ?)
         ORDER BY t.priority, t.due_at IS NULL, t.due_at, c.created_at, t.concept_id`,
        [actor, actor],
      );
      const my_open_tasks: TaskSummary[] = [];
      for (const t of tasks) {
        if (acl && !canReadTask(acl, t.concept_id, t.project_id)) continue;
        const live = leaseLive(t, now);
        // assigned to me and open (an expired claim counts as open), or claimed by me
        const mine = live ? t.lease_owner === actor : t.assignee === actor;
        if (!mine) continue;
        const summary: TaskSummary = {
          id: t.concept_id,
          state: live ? "claimed" : "open",
          kind: t.kind,
          priority: t.priority,
          ready: t.ready === 1,
        };
        if (t.title !== null) summary.title = t.title;
        if (t.project_id !== null) summary.project = t.project_id;
        if (t.due_at !== null) summary.due = t.due_at;
        if (live && t.lease_until !== null) summary.lease_until = t.lease_until;
        my_open_tasks.push(summary);
      }

      const blockedTasks = await tx.all<{
        concept_id: string;
        title: string | null;
        state: TaskStateName;
        kind: string;
        priority: number;
        ready: number;
        project_id: string | null;
        due_at: string | null;
        assignee: string | null;
        lease_owner: string | null;
        lease_until: string | null;
      }>(
        `SELECT t.concept_id, c.title, t.state, t.kind, t.priority, t.ready, t.project_id, t.due_at,
                t.assignee, t.lease_owner, t.lease_until
         FROM tasks t JOIN concepts c ON c.id = t.concept_id
         WHERE t.state = 'blocked'
           AND (
             t.assignee = ?
             OR t.lease_owner = ?
             OR (
               t.assignee IS NULL
               AND EXISTS (
                 SELECT 1 FROM tasks b
                 WHERE b.blocks = t.concept_id
                   AND b.created_by = ?
                   AND b.state NOT IN ('done', 'cancelled')
               )
             )
           )
         ORDER BY t.priority, t.due_at IS NULL, t.due_at, c.created_at, t.concept_id`,
        [actor, actor, actor],
      );

      const aclReadableBlocked = blockedTasks.filter(
        (t) => acl === null || canReadTask(acl, t.concept_id, t.project_id),
      );

      const unassignedMatchedIds = aclReadableBlocked
        .filter((t) => acl !== null && t.assignee !== actor && t.lease_owner !== actor)
        .map((t) => t.concept_id);
      const verifiedUnassignedIds = new Set<string>();
      if (acl !== null && unassignedMatchedIds.length > 0) {
        const unassignedPlaceholders = unassignedMatchedIds.map(() => "?").join(", ");
        const creatorBlockers = await tx.all<{
          concept_id: string;
          project_id: string | null;
          blocks: string;
        }>(
          `SELECT concept_id, project_id, blocks
           FROM tasks
           WHERE blocks IN (${unassignedPlaceholders})
             AND created_by = ?
             AND state NOT IN ('done', 'cancelled')`,
          [...unassignedMatchedIds, actor],
        );
        for (const b of creatorBlockers) {
          if (canReadTask(acl, b.concept_id, b.project_id)) {
            verifiedUnassignedIds.add(b.blocks);
          }
        }
      }

      const visibleBlockedTasks = aclReadableBlocked.filter(
        (t) =>
          acl === null ||
          t.assignee === actor ||
          t.lease_owner === actor ||
          verifiedUnassignedIds.has(t.concept_id),
      );

      const blockersByTask = new Map<string, Map<string, BlockerRow>>();
      if (visibleBlockedTasks.length > 0) {
        const blockedIds = visibleBlockedTasks.map((t) => t.concept_id);
        const placeholders = blockedIds.map(() => "?").join(", ");
        const blockerRows = await tx.all<BlockerRow>(
          `SELECT b.blocks AS blocked_id, b.concept_id, c.title, b.state, b.project_id,
                  b.assignee, b.lease_owner, b.lease_until, b.priority, b.due_at, c.created_at
           FROM tasks b
           JOIN concepts c ON c.id = b.concept_id
           WHERE b.blocks IN (${placeholders})
             AND b.state NOT IN ('done', 'cancelled')
           UNION ALL
           SELECT d.task_id AS blocked_id, b.concept_id, c.title, b.state, b.project_id,
                  b.assignee, b.lease_owner, b.lease_until, b.priority, b.due_at, c.created_at
           FROM task_deps d
           JOIN tasks b ON b.concept_id = d.depends_on
           JOIN concepts c ON c.id = b.concept_id
           WHERE d.task_id IN (${placeholders})
             AND b.state NOT IN ('done', 'cancelled')
           UNION ALL
           SELECT b.parent_id AS blocked_id, b.concept_id, c.title, b.state, b.project_id,
                  b.assignee, b.lease_owner, b.lease_until, b.priority, b.due_at, c.created_at
           FROM tasks b
           JOIN concepts c ON c.id = b.concept_id
           WHERE b.parent_id IN (${placeholders})
             AND b.state NOT IN ('done', 'cancelled')`,
          [...blockedIds, ...blockedIds, ...blockedIds],
        );
        for (const b of blockerRows) {
          if (acl && !canReadTask(acl, b.concept_id, b.project_id)) continue;
          let map = blockersByTask.get(b.blocked_id);
          if (!map) {
            map = new Map<string, BlockerRow>();
            blockersByTask.set(b.blocked_id, map);
          }
          if (!map.has(b.concept_id)) {
            map.set(b.concept_id, b);
          }
        }
      }

      const waiting_on: WaitingOnTask[] = visibleBlockedTasks.map((t) => {
        const blockers: BlockerSummary[] = [...(blockersByTask.get(t.concept_id)?.values() ?? [])]
          .sort(compareBlockerRows)
          .map((b) => {
            const live = leaseLive(b, now);
            const state: TaskStateName = live
              ? "claimed"
              : b.state === "claimed"
                ? "open"
                : b.state;
            const summary: BlockerSummary = {
              id: b.concept_id,
              state,
            };
            if (b.title !== null) summary.title = b.title;
            if (b.assignee !== null) summary.assignee = b.assignee;
            if (live && b.lease_owner !== null) summary.claimed_by = b.lease_owner;
            return summary;
          });
        const summary: WaitingOnTask = {
          id: t.concept_id,
          state: "blocked",
          kind: t.kind,
          priority: t.priority,
          ready: t.ready === 1,
          blockers,
        };
        if (t.title !== null) summary.title = t.title;
        if (t.project_id !== null) summary.project = t.project_id;
        if (t.due_at !== null) summary.due = t.due_at;
        return summary;
      });

      const [getting_started, key_concepts, sleepBriefCandidate] = await Promise.all([
        computeGettingStarted(tx, waiting_on.length, visibility),
        computeKeyConcepts(tx, now, acl, visibility, this.#rankingWeights),
        computeOrientSleepBriefInTx(tx, {
          acl,
          ...(visibility !== undefined ? { visibility } : {}),
          ...(options.sleeperConfigured !== undefined
            ? { sleeperConfigured: options.sleeperConfigured }
            : {}),
        }),
      ]);
      const sleep_brief =
        sleepBriefCandidate.pending_proposals > 0 ? sleepBriefCandidate : undefined;

      if (acl === null) {
        const head =
          (await tx.get<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events"))?.seq ?? 0;
        const changes = await tx.all<{
          id: number;
          at: string;
          actor: string | null;
          message: string | null;
        }>("SELECT id, at, actor, message FROM changes ORDER BY id DESC LIMIT ?", [RECENT_CHANGES]);
        const recent_changes = [];
        for (const change of changes) {
          let title = change.message;
          if (title === null || title === "") {
            // ASSUMPTION: a change without a message is titled by the concepts it touched.
            const touched = await tx.all<{ concept_id: string; title: string | null }>(
              `SELECT r.concept_id, c.title FROM concept_revisions r LEFT JOIN concepts c ON c.id = r.concept_id
               WHERE r.change_id = ? ORDER BY r.concept_id LIMIT 4`,
              [change.id],
            );
            const names = touched.slice(0, 3).map((t) => t.title ?? t.concept_id);
            title = names.join(", ") + (touched.length > 3 ? ", …" : "");
          }
          recent_changes.push({
            id: formatChangeId(change.id),
            title,
            at: change.at,
            author: change.actor ?? "system",
          });
        }
        const result: OrientResult = {
          actor,
          sections,
          my_open_tasks,
          waiting_on,
          inbox_cursor: head,
          recent_changes,
          key_concepts,
        };
        if (getting_started !== undefined) {
          result.getting_started = getting_started;
        }
        if (sleep_brief !== undefined) {
          result.sleep_brief = sleep_brief;
        }
        if (conceptTypes !== undefined) {
          result.concept_types = conceptTypes;
        }
        if (archivedSections !== undefined) {
          result.archived_sections = archivedSections;
        }
        return result;
      }

      const eventCtx = await createEventAclContext(tx, acl, visibility);
      const head = await findVisibleEventsHead(tx, eventCtx);
      const recent_changes: OrientResult["recent_changes"] = [];
      const batchSize = RECENT_CHANGES * 3;
      let cursorId: number | undefined;
      while (recent_changes.length < RECENT_CHANGES) {
        const batch =
          cursorId === undefined
            ? await tx.all<{
                id: number;
                at: string;
                actor: string | null;
                message: string | null;
              }>("SELECT id, at, actor, message FROM changes ORDER BY id DESC LIMIT ?", [batchSize])
            : await tx.all<{
                id: number;
                at: string;
                actor: string | null;
                message: string | null;
              }>(
                "SELECT id, at, actor, message FROM changes WHERE id < ? ORDER BY id DESC LIMIT ?",
                [cursorId, batchSize],
              );
        if (batch.length === 0) break;
        const classified = await classifyChangesForAcl(
          tx,
          batch.map((c) => c.id),
          acl,
          eventCtx,
        );
        for (const change of batch) {
          const info = classified.get(change.id);
          if (!info?.visible) continue;
          let title: string;
          if (info.hasHidden || change.message === null || change.message === "") {
            title = summarizeVisibleConcepts(info.visibleConcepts);
          } else {
            title = change.message;
          }
          recent_changes.push({
            id: formatChangeId(change.id),
            title,
            at: change.at,
            author: change.actor ?? "system",
          });
          if (recent_changes.length >= RECENT_CHANGES) break;
        }
        if (batch.length < batchSize) break;
        const lastInBatch = batch[batch.length - 1];
        if (!lastInBatch) break;
        cursorId = lastInBatch.id;
      }

      const result: OrientResult = {
        actor,
        sections,
        my_open_tasks,
        waiting_on,
        inbox_cursor: head,
        recent_changes,
        key_concepts,
      };
      if (getting_started !== undefined) {
        result.getting_started = getting_started;
      }
      if (sleep_brief !== undefined) {
        result.sleep_brief = sleep_brief;
      }
      if (conceptTypes !== undefined) {
        result.concept_types = conceptTypes;
      }
      if (archivedSections !== undefined) {
        result.archived_sections = archivedSections;
      }
      return result;
    });
  }
}
