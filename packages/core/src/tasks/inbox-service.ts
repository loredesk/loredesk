import type { Clock } from "../clock.js";
import { ChangeService } from "../concepts/change-service.js";
import { leaseLive } from "../concepts/structured.js";
import { formatChangeId, parseActorId } from "../ids.js";
import type { Storage } from "../storage/types.js";
import { expireExpiredLeases } from "./lifecycle.js";
import type { TaskStateName } from "./types.js";

export const DEFAULT_INBOX_LIMIT = 50;
export const MAX_INBOX_LIMIT = 200;
export const RECENT_CHANGES = 10;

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

export interface OrientSection {
  path: string;
  concepts: number;
  description?: string;
}

export interface OrientResult {
  actor: string;
  sections: OrientSection[];
  my_open_tasks: TaskSummary[];
  inbox_cursor: number;
  recent_changes: { id: string; title: string; at: string; author: string }[];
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
    case "task.blocked":
      return `"${title}" is blocked, waiting for ${String(payload.by)}`;
    case "task.unblocked":
      return `"${title}" is open again: ${String(payload.by)} is finished`;
    case "task.commented":
      return `${who} commented on "${title}": ${quote(payload.comment)}`;
    case "task.ready":
      return `"${title}" is ready: its dependencies are finished`;
    case "task.done":
      return payload.auto === true
        ? `"${title}" is done: all its children are finished`
        : `${who} finished "${title}": ${quote(payload.result)}`;
    case "task.cancelled":
      return `${who} cancelled "${title}"`;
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
      return `"${title}" recurred from ${String(payload.previous ?? "previous task")}${when}`;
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

/**
 * inbox and orient: read views over events, tasks and concepts.
 */
export class InboxService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #changes: ChangeService;

  constructor(options: { storage: Storage; clock: Clock; changes?: ChangeService }) {
    this.#storage = options.storage;
    this.#clock = options.clock;
    this.#changes =
      options.changes ?? new ChangeService({ storage: options.storage, clock: options.clock });
  }

  /**
   * Events relevant to the actor: tasks assigned to them, tasks they hold by a
   * live lease (including events that happened while they held the lease), tasks
   * they created, tasks they blocked on (they created a task that blocks it),
   * comments on any of these, and expiry of their own leases.
   */
  async inbox(actor: string, input: InboxInput = {}): Promise<InboxResult> {
    parseActorId(actor);
    await expireExpiredLeases(this.#changes);
    const now = this.#clock.now();
    const since = Math.max(0, Math.trunc(input.since ?? 0));
    const limit = Math.min(
      Math.max(Math.trunc(input.limit ?? DEFAULT_INBOX_LIMIT), 1),
      MAX_INBOX_LIMIT,
    );
    return this.#storage.transaction(async (tx) => {
      const head =
        (await tx.get<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events"))?.seq ?? 0;
      const isSleeper =
        (await tx.get<{ role: string }>(
          "SELECT role FROM actor_roles WHERE actor = ? AND role = 'sleeper'",
          [actor],
        )) !== undefined;
      // ASSUMPTION: relevance is judged against the current tasks table plus the
      // event-time lease holder (e.lease_owner), your own actions are not echoed
      // back (except `task.recurred`, which notifies the new occurrence's assignee/creator
      // even when they completed the previous occurrence), and events with no task
      // (concept.written…) are left out — except `sleep.due`, which is delivered to
      // actors holding the `sleeper` role.
      const sleeperClause = isSleeper ? "OR e.kind = 'sleep.due'" : "";
      const rows = await tx.all<EventRow>(
        `SELECT e.seq, e.at, e.actor, e.kind, e.concept_id, e.payload, c.title
         FROM events e
         LEFT JOIN tasks t ON t.concept_id = e.concept_id
         LEFT JOIN concepts c ON c.id = e.concept_id
         WHERE e.seq > ? AND e.seq <= ?
           AND (
             (
               t.concept_id IS NOT NULL
               AND (e.kind LIKE 'task.%' OR e.kind = 'lease.expired')
               AND (e.actor IS NULL OR e.actor <> ? OR e.kind = 'task.recurred')
               AND (t.assignee = ? OR t.created_by = ?
                    OR (t.state = 'claimed' AND t.lease_owner = ? AND t.lease_until IS NOT NULL AND t.lease_until > ?)
                    OR e.lease_owner = ?
                    OR EXISTS (SELECT 1 FROM tasks b WHERE b.blocks = t.concept_id AND b.created_by = ?)
                    OR (e.kind = 'lease.expired' AND json_extract(e.payload, '$.owner') = ?))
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
    });
  }

  async orient(actor: string): Promise<OrientResult> {
    parseActorId(actor);
    await expireExpiredLeases(this.#changes);
    const now = this.#clock.now();
    return this.#storage.transaction(async (tx) => {
      // Every folder prefix (top-level and nested) containing non-archived concepts,
      // with subtree concept counts (excluding archived) and stored section descriptions.
      const conceptRows = await tx.all<{ id: string }>(
        "SELECT id FROM concepts WHERE instr(id, '/') > 0 AND status <> 'archived'",
      );
      const sectionCounts = new Map<string, number>();
      for (const { id } of conceptRows) {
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
      return { actor, sections, my_open_tasks, inbox_cursor: head, recent_changes };
    });
  }
}
