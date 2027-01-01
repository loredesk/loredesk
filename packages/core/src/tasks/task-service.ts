import {
  type AclView,
  canReadTask,
  canWriteTask,
  effectiveTaskAccess,
  hasReadRestrictions,
  hasWriteRestrictions,
  loadCurrentAclBodyRedactor,
  loadCurrentAclVisibility,
} from "../acl/index.js";
import {
  type ChangeScope,
  type ChangeService,
  DEFAULT_LINK_WEIGHT,
} from "../concepts/change-service.js";
import {
  computeTaskRollup,
  extractProposedClosureFromSnapshot,
  leaseLive,
  loadTaskRow,
  type TaskRow,
} from "../concepts/structured.js";
import type { Concept, ConceptState } from "../concepts/types.js";
import type {
  ListTasksOutput,
  ListTasksQuery,
  ProjectRoadmapInput,
  TaskListItem,
} from "../contracts/rest.js";
import { assertNoDueInTaskUpdate } from "../contracts/tools.js";
import { LoredeskError } from "../errors.js";
import {
  cryptoRandomBytes,
  generateTaskId,
  normalizeExplicitTaskId,
  parseActorId,
  type RandomBytes,
} from "../ids.js";
import { loadTaskScratch } from "../scratch/scratch-service.js";
import type { SqlValue, Storage } from "../storage/types.js";
import {
  expireExpiredLeases,
  type LoadedTask,
  loadTask,
  maybeAutoComplete,
  onTaskFinished,
  putTask,
  reopenDoneAncestors,
} from "./lifecycle.js";
import { taskRemindMarkerKey, upsertTaskTimeMarker } from "./reminder-markers.js";
import { nextLocalOccurrence, nextOccurrence, parseRrule, tryParseRrule } from "./rrule.js";
import {
  buildProjectRoadmap,
  collectDescendantScheduleDates,
  computeDerivedSchedule,
  computeTaskQueryRank,
  diffCalendarDays,
  emptyTaskTabCounts,
  extractCalendarDate,
  isTaskBlockedOnHuman,
  matchesTaskFilter,
  matchesTaskTab,
  normalizeTaskQuery,
  type ProjectRoadmapOutput,
  parseIsoCalendarDate,
  type RoadmapTaskInput,
  resolveTaskTabOptions,
  TASK_FILTER_NONE,
  type TaskTabCounts,
  todayCalendarDate,
  validateScheduleRange,
  validateTaskFilterDates,
  validateTaskQuery,
} from "./schedule.js";
import { isFinished, type TaskAction, transition } from "./state.js";
import {
  formatTaskTime,
  formatZonelessWallTime,
  hasExplicitTimeZone,
  isDateOnlyTaskTime,
  isValidTaskTimeMs,
  parseTaskTime,
  parseZonelessWallMs,
  sameTaskTime,
  shiftTaskTime,
} from "./time.js";
import { floatingMsToUtcMs, loadDeskTimezone, utcMsToFloatingMs } from "./timezone.js";
import {
  canonicalTask,
  DEFAULT_KINDS,
  isValidSortOrder,
  MAX_SORT_ORDER,
  MIN_SORT_ORDER,
  type ProposedClosure,
  type TaskApproveClosureInput,
  type TaskApproveClosureResult,
  type TaskClaimInput,
  type TaskCompleteHumanInput,
  type TaskCompleteHumanResult,
  type TaskCreateInput,
  type TaskCreateOnConflict,
  type TaskCreateResult,
  type TaskDismissClosureInput,
  type TaskDismissClosureResult,
  type TaskFields,
  type TaskHandoffInput,
  type TaskHandoffResult,
  type TaskProposalResult,
  type TaskProposeDoneInput,
  type TaskProposeDoneResult,
  type TaskRef,
  type TaskReorderInput,
  type TaskReorderItem,
  type TaskReorderResult,
  type TaskState,
  type TaskStateName,
  type TaskUpdateInput,
  type TaskUpdateResult,
} from "./types.js";

export const DEFAULT_LEASE_SECONDS = 900;
export const MAX_LEASE_SECONDS = 7200;
/** task_claim returns at most this many linked concepts as context. */
export const MAX_CLAIM_CONTEXT = 10;

const TASK_LIST_CURSOR_RE = /^o:(?:0|[1-9]\d*)$/;

/** Encodes a zero-based offset into an opaque pagination cursor for `task_list`. */
export function encodeTaskListCursor(offset: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new LoredeskError("INVALID_INPUT", "Invalid task_list pagination offset", { offset });
  }
  return `o:${offset}`;
}

/** Decodes an opaque `task_list` pagination cursor back to a non-negative integer offset. */
export function decodeTaskListCursor(cursor: string): number {
  if (!TASK_LIST_CURSOR_RE.test(cursor)) {
    throw new LoredeskError("INVALID_INPUT", "Invalid task_list cursor", { cursor });
  }
  const offset = Number.parseInt(cursor.slice(2), 10);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new LoredeskError("INVALID_INPUT", "Invalid task_list cursor", { cursor });
  }
  return offset;
}

/** Resolves the starting zero-based offset from `cursor` (precedence) or `offset`. */
export function resolveTaskListOffset(query: {
  cursor?: string | undefined;
  offset?: number | undefined;
}): number {
  if (query.cursor !== undefined) {
    return decodeTaskListCursor(query.cursor);
  }
  if (query.offset !== undefined) {
    if (!Number.isSafeInteger(query.offset) || query.offset < 0) {
      throw new LoredeskError("INVALID_INPUT", "Invalid task_list offset", {
        offset: query.offset,
      });
    }
    return query.offset;
  }
  return 0;
}

export interface TaskClaimResult {
  task: Concept & { task: TaskFields };
  /** Concepts linked from the task body, read for the caller. */
  context: Concept[];
  /** Task-scoped scratch notes of the claimer. */
  scratch: Record<string, unknown>;
}

function addSeconds(iso: string, seconds: number): string {
  return new Date(Date.parse(iso) + seconds * 1000).toISOString();
}

function clampLease(seconds: number | undefined): number {
  const value = Math.trunc(seconds ?? DEFAULT_LEASE_SECONDS);
  return Math.min(Math.max(value, 1), MAX_LEASE_SECONDS);
}

function validateSortOrder(value: unknown, field = "sort_order"): number {
  if (!isValidSortOrder(value)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid ${field} '${String(value)}' (expected signed 32-bit integer between ${MIN_SORT_ORDER} and ${MAX_SORT_ORDER})`,
      { field, min: MIN_SORT_ORDER, max: MAX_SORT_ORDER },
    );
  }
  return value;
}

function normalizeTaskId(raw: string): string {
  const trimmed = raw.trim();
  if (/^t-[a-z2-7]{6}$/.test(trimmed)) {
    return `tasks/${trimmed}`;
  }
  return trimmed;
}

function parseEventPayload(raw: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
    return {};
  }
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }
  return {};
}

function sameTask(a: TaskState, b: TaskState): boolean {
  return JSON.stringify(canonicalTask(a)) === JSON.stringify(canonicalTask(b));
}

function normalizeRef(ref: TaskRef): TaskRef {
  const out: TaskRef = { type: ref.type };
  if (ref.url !== undefined) out.url = ref.url;
  if (ref.name !== undefined) out.name = ref.name;
  return out;
}

function mergeRefs(existing: readonly TaskRef[], added: readonly TaskRef[]): TaskRef[] {
  const out = existing.map(normalizeRef);
  const seen = new Set(out.map((r) => JSON.stringify(r)));
  for (const raw of added) {
    const ref = normalizeRef(raw);
    const key = JSON.stringify(ref);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

async function loadProjectKinds(
  scope: ChangeScope,
  projectId: string | undefined,
): Promise<readonly string[]> {
  if (projectId === undefined) return DEFAULT_KINDS;
  const project = await scope.load(projectId);
  if (!project?.state.project) {
    throw new LoredeskError("NOT_FOUND", `Project ${projectId} does not exist`, {
      id: projectId,
    });
  }
  return project.state.project.kinds;
}

function assertValidParentKind(
  kinds: readonly string[],
  parentKind: string,
  childKind: string,
): void {
  const parentRank = kinds.indexOf(parentKind);
  const childRank = kinds.indexOf(childKind);
  if (parentRank === -1 || childRank === -1 || childRank <= parentRank) {
    throw new LoredeskError(
      "INVALID_KIND",
      `Child kind '${childKind}' must rank lower than parent kind '${parentKind}' in ${kinds.join(", ")}`,
      { kind: childKind, parent_kind: parentKind, kinds },
    );
  }
}

async function loadVisibleTask(
  scope: ChangeScope,
  id: string,
  acl: AclView | null,
): Promise<LoadedTask> {
  if (acl !== null && !acl.canRead(id)) {
    throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
  }
  const loaded = await loadTask(scope, id);
  if (acl !== null && !canReadTask(acl, id, loaded.task.project)) {
    throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
  }
  return loaded;
}

async function isTaskReadable(
  scope: ChangeScope,
  id: string,
  acl: AclView | null,
): Promise<boolean> {
  if (acl === null) return true;
  if (!acl.canRead(id)) return false;
  const row = await loadTaskRow(scope.tx, id);
  return row === undefined || canReadTask(acl, id, row.project_id);
}

/**
 * task_create, task_claim and task_update. Every change goes through
 * ChangeService.transact; transitions come from tasks/state.ts only.
 */
export class TaskService {
  readonly #changes: ChangeService;
  readonly #random: RandomBytes;

  readonly #storage: Storage | undefined;

  constructor(options: { changes: ChangeService; random?: RandomBytes; storage?: Storage }) {
    this.#changes = options.changes;
    this.#storage = options.storage;
    this.#random = options.random ?? cryptoRandomBytes;
  }

  /**
   * Desk timezone used for `recur` validation (`UNTIL` grammar). Validation runs outside the write
   * transaction so invalid input never expires leases; without a storage handle, UTC grammar applies.
   */
  async #validationTimeZone(): Promise<string | undefined> {
    return this.#storage === undefined ? undefined : loadDeskTimezone(this.#storage);
  }

  /** Turns claims whose lease ran out back into open tasks (lease.expired). */
  async expireLeases(): Promise<string[]> {
    return expireExpiredLeases(this.#changes);
  }

  async taskCreate(
    actor: string,
    input: TaskCreateInput,
    options: { acl?: AclView | null } = {},
  ): Promise<TaskCreateResult> {
    parseActorId(actor);
    if (input.assignee !== undefined) parseActorId(input.assignee);
    const onConflict: TaskCreateOnConflict = input.on_conflict ?? "error";
    if (onConflict !== "error" && onConflict !== "skip") {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Invalid on_conflict '${String(onConflict)}' (expected 'error' or 'skip')`,
        { field: "on_conflict", on_conflict: onConflict },
      );
    }
    const explicitId = input.id !== undefined ? normalizeExplicitTaskId(input.id) : undefined;
    const sortOrder =
      input.sort_order !== undefined && input.sort_order !== null
        ? validateSortOrder(input.sort_order)
        : undefined;
    const startDate =
      input.start_date !== undefined
        ? parseIsoCalendarDate(input.start_date, "start_date")
        : undefined;
    const explicitDueDate =
      input.due_date !== undefined ? parseIsoCalendarDate(input.due_date, "due_date") : undefined;
    let resolvedDue: string | undefined;
    let resolvedDueDate: string | undefined;
    if (explicitDueDate !== undefined && input.due !== undefined) {
      const extracted = extractCalendarDate(input.due);
      if (extracted !== explicitDueDate) {
        throw new LoredeskError("INVALID_SCHEDULE", "due_date does not match due", {
          due: input.due,
          due_date: explicitDueDate,
        });
      }
      resolvedDue = input.due;
      resolvedDueDate = explicitDueDate;
    } else if (explicitDueDate !== undefined) {
      resolvedDue = explicitDueDate;
      resolvedDueDate = explicitDueDate;
    } else if (input.due !== undefined) {
      resolvedDue = input.due;
      resolvedDueDate = extractCalendarDate(input.due);
    }
    validateScheduleRange(startDate, resolvedDueDate);

    const remindMs = input.remind_at !== undefined ? parseTaskTime(input.remind_at) : undefined;
    if (input.remind_at !== undefined && remindMs === undefined) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `Invalid remind_at value: '${input.remind_at}' (expected ISO 8601 date YYYY-MM-DD or timestamp)`,
        { field: "remind_at" },
      );
    }
    if (input.recur !== undefined) {
      parseRrule(input.recur, await this.#validationTimeZone());
      const dueMs = resolvedDue !== undefined ? parseTaskTime(resolvedDue) : undefined;
      // ASSUMPTION: recurring tasks require a valid ISO 8601 due or remind_at anchor so completion can schedule the next occurrence.
      if (dueMs === undefined && remindMs === undefined) {
        throw new LoredeskError(
          "INVALID_INPUT",
          "Recurring tasks require a valid ISO 8601 due or remind_at anchor",
          { field: "recur" },
        );
      }
    }
    const acl = hasWriteRestrictions(options.acl) ? options.acl : null;
    await this.expireLeases();
    return this.#changes.transact(actor, "task", `create task: ${input.title}`, async (scope) => {
      let parent: LoadedTask | undefined;
      if (input.parent !== undefined) {
        parent = await loadVisibleTask(scope, input.parent, acl);
      }
      // ASSUMPTION: omitting project on a child inherits its parent's project.
      const projectId = input.project ?? parent?.task.project;
      const id = explicitId ?? (await this.#newTaskId(scope));
      if (acl !== null) {
        if (projectId !== undefined && !acl.canRead(projectId)) {
          throw new LoredeskError("NOT_FOUND", `Project ${projectId} does not exist`, {
            id: projectId,
          });
        }
        const newAccess = effectiveTaskAccess(acl, id, projectId);
        if (newAccess === "none") {
          throw new LoredeskError("NOT_FOUND", `${id} does not exist`, { id });
        }
        if (newAccess === "read") {
          const deniedTarget = projectId !== undefined && !acl.canWrite(projectId) ? projectId : id;
          throw new LoredeskError("FORBIDDEN", `Write access denied for '${deniedTarget}'`, {
            id: deniedTarget,
          });
        }
      }
      if (explicitId !== undefined) {
        const existing = await scope.load(id);
        if (existing !== undefined) {
          if (acl !== null) {
            const existingAccess = effectiveTaskAccess(acl, id, existing.state.task?.project);
            if (existingAccess === "none") {
              throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
            }
            if (existingAccess === "read") {
              throw new LoredeskError("FORBIDDEN", `Write access denied for '${id}'`, { id });
            }
          }
          if (onConflict === "error") {
            throw new LoredeskError("ALREADY_EXISTS", `Task ${id} already exists`, { id });
          }
          if (existing.state.task === undefined) {
            throw new LoredeskError(
              "ALREADY_EXISTS",
              `Concept ${id} already exists and is not a task`,
              { id },
            );
          }
          const taskRow = await loadTaskRow(scope.tx, id);
          const live = taskRow ? leaseLive(taskRow, scope.now) : false;
          const effectiveState: TaskStateName =
            existing.state.task.state === "claimed" && !live ? "open" : existing.state.task.state;
          const ready = taskRow ? taskRow.ready === 1 : true;
          return {
            id,
            state: effectiveState,
            ready,
            created: false,
            skipped: true,
          };
        }
      }
      const kinds = await loadProjectKinds(scope, projectId);
      if (parent !== undefined && projectId !== parent.task.project) {
        throw new LoredeskError(
          "INVALID_KIND",
          `Parent ${input.parent} belongs to project ${parent.task.project ?? "none"}, not ${projectId ?? "none"}`,
          {
            parent: input.parent,
            project: projectId ?? null,
            parent_project: parent.task.project ?? null,
          },
        );
      }
      // ASSUMPTION: the default kind is the project's lowest-ranked kind (the leaf).
      const kind = input.kind ?? kinds[kinds.length - 1] ?? "task";
      if (!kinds.includes(kind)) {
        throw new LoredeskError(
          "INVALID_KIND",
          `Kind '${kind}' is not one of ${kinds.join(", ")}`,
          { kind, kinds },
        );
      }
      if (parent !== undefined) {
        assertValidParentKind(kinds, parent.task.kind, kind);
        if (parent.effective === "cancelled") {
          throw new LoredeskError(
            "INVALID_TRANSITION",
            `Cannot attach a child to a parent that is ${parent.effective}`,
            { parent: input.parent, state: parent.effective },
          );
        }
      }

      let blocked: LoadedTask | undefined;
      if (input.blocks !== undefined) {
        blocked = await loadVisibleTask(scope, input.blocks, acl);
        if (acl !== null && !canWriteTask(acl, input.blocks, blocked.task.project)) {
          throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.blocks}'`, {
            id: input.blocks,
          });
        }
        // ASSUMPTION: you cannot park a task someone else holds a live lease on.
        if (blocked.holder !== undefined && blocked.holder !== actor) {
          throw new LoredeskError("LEASE_HELD", `${input.blocks} is claimed by ${blocked.holder}`, {
            id: input.blocks,
            lease_owner: blocked.holder,
          });
        }
        transition(blocked.effective, "block");
      }

      const dependsOn = input.depends_on ? [...new Set(input.depends_on)].sort() : [];
      for (const depId of dependsOn) {
        await loadVisibleTask(scope, depId, acl);
      }

      const task: TaskState = {
        kind,
        state: "open",
        created_by: actor,
        depends_on: dependsOn,
        priority: input.priority ?? 2,
        refs: mergeRefs([], input.refs ?? []),
      };
      if (input.assignee !== undefined) task.assignee = input.assignee;
      if (projectId !== undefined) task.project = projectId;
      if (input.parent !== undefined) task.parent = input.parent;
      if (input.blocks !== undefined) task.blocks = input.blocks;
      if (sortOrder !== undefined) task.sort_order = sortOrder;
      if (startDate !== undefined) task.start_date = startDate;
      if (resolvedDue !== undefined) task.due = resolvedDue;
      if (resolvedDueDate !== undefined) task.due_date = resolvedDueDate;
      if (input.remind_at !== undefined) task.remind_at = input.remind_at;
      if (input.recur !== undefined) task.recur = input.recur;

      await scope.put(id, {
        type: "Task",
        title: input.title,
        tags: input.tags ?? [],
        extra: {},
        status: "published",
        body: input.body,
        task,
      });
      await scope.event("task.created", id, {
        title: input.title,
        assignee: input.assignee ?? null,
      });
      if (input.assignee !== undefined) {
        await scope.event("task.assigned", id, { title: input.title, assignee: input.assignee });
      }
      if (parent !== undefined && parent.effective === "done") {
        await reopenDoneAncestors(scope, parent.current.row.id, id, acl);
      }

      const result: TaskCreateResult = {
        id,
        state: "open",
        ready: true,
        ...(input.id !== undefined || input.on_conflict !== undefined
          ? { created: true, skipped: false }
          : {}),
      };
      if (blocked) {
        const next = { ...blocked.task, state: transition(blocked.effective, "block") };
        await putTask(scope, blocked.current, next, null);
        await scope.event("task.blocked", blocked.current.row.id, {
          title: blocked.current.row.title,
          by: id,
        });
        result.blocked_parent = blocked.current.row.id;
      }
      const row = await loadTaskRow(scope.tx, id);
      result.ready = row ? row.ready === 1 : true;
      return result;
    });
  }

  async taskClaim(
    actor: string,
    input: TaskClaimInput = {},
    options: { acl?: AclView | null } = {},
  ): Promise<TaskClaimResult> {
    parseActorId(actor);
    await this.expireLeases();
    const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;
    const readOptions = options.acl ? { acl: options.acl } : undefined;
    return this.#changes.transact(actor, "task", "claim task", async (scope) => {
      const seconds = clampLease(input.lease_seconds);
      let id = input.id;
      if (id === undefined) {
        id = await this.#nextInQueue(scope, actor, input, writeAcl);
        if (id === undefined)
          throw new LoredeskError("NOTHING_TO_CLAIM", "No ready task to claim", {});
      } else if (writeAcl !== null) {
        const idAccess = writeAcl.accessFor(id);
        if (idAccess === "none") {
          throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
        }
        if (idAccess === "read") {
          throw new LoredeskError("FORBIDDEN", `Write access denied for '${id}'`, { id });
        }
      }
      if (scope.tx.dialect === "postgres") {
        // Lock task and concept rows in deterministic order so concurrent taskClaim / taskHandoff serialize cleanly on PG.
        await scope.tx.get<{ concept_id: string }>(
          "SELECT concept_id FROM tasks WHERE concept_id = ? FOR UPDATE",
          [id],
        );
        await scope.tx.get<{ id: string }>("SELECT id FROM concepts WHERE id = ? FOR UPDATE", [id]);
      }
      const loaded = await loadTask(scope, id);
      if (writeAcl !== null) {
        const access = effectiveTaskAccess(writeAcl, id, loaded.task.project);
        if (access === "none") {
          throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
        }
        if (access === "read") {
          throw new LoredeskError("FORBIDDEN", `Write access denied for '${id}'`, { id });
        }
      }
      if (loaded.task.assignee !== undefined && loaded.task.assignee !== actor) {
        throw new LoredeskError(
          "NOT_ASSIGNED_TO_YOU",
          `${id} is assigned to ${loaded.task.assignee}`,
          {
            id,
            assignee: loaded.task.assignee,
          },
        );
      }
      if (loaded.holder !== undefined && loaded.holder !== actor) {
        throw new LoredeskError("LEASE_HELD", `${id} is claimed by ${loaded.holder}`, {
          id,
          lease_owner: loaded.holder,
        });
      }
      const nextState = transition(loaded.effective, "claim");
      if (loaded.row.ready !== 1) {
        throw new LoredeskError("NOT_READY", `${id} has unfinished dependencies`, { id });
      }
      const lease = { owner: actor, until: addSeconds(scope.now, seconds) };
      if (loaded.holder === actor) {
        await scope.setLease(id, lease); // re-claiming your own task renews the lease
      } else {
        await putTask(scope, loaded.current, { ...loaded.task, state: nextState }, lease);
      }
      await scope.event("task.claimed", id, {
        title: loaded.current.row.title,
        lease_until: lease.until,
      });
      const [concept] = (await scope.read({ ids: [id] }, readOptions)).concepts;
      if (!concept?.task) throw new Error(`Task ${id} vanished during claim`);
      // Linked concepts ordered by link weight desc, then existing body link order;
      // broken links and self-links are skipped.
      const linked = concept.links.filter((dst) => dst !== id);
      let orderedLinked = linked;
      if (linked.length > 1) {
        const weightRows = await scope.tx.all<{ dst: string; weight: number }>(
          `SELECT dst, MAX(COALESCE(weight, ?)) AS weight
           FROM links
           WHERE src = ? AND dst <> ?
           GROUP BY dst`,
          [DEFAULT_LINK_WEIGHT, id, id],
        );
        const weightByDst = new Map(weightRows.map((r) => [r.dst, r.weight]));
        const orderByDst = new Map(linked.map((dst, index) => [dst, index]));
        orderedLinked = [...linked].sort((a, b) => {
          const wa = weightByDst.get(a) ?? DEFAULT_LINK_WEIGHT;
          const wb = weightByDst.get(b) ?? DEFAULT_LINK_WEIGHT;
          if (wb !== wa) return wb - wa;
          return (orderByDst.get(a) ?? 0) - (orderByDst.get(b) ?? 0);
        });
      }
      const context = (await scope.read({ ids: orderedLinked }, readOptions)).concepts.slice(
        0,
        MAX_CLAIM_CONTEXT,
      );
      const scratch = await loadTaskScratch(scope.tx, actor, id, scope.now);
      return {
        task: concept as Concept & { task: TaskFields },
        context,
        scratch,
      };
    });
  }

  async taskUpdate(
    actor: string,
    input: TaskUpdateInput,
    options: { acl?: AclView | null } = {},
  ): Promise<TaskUpdateResult> {
    parseActorId(actor);
    assertNoDueInTaskUpdate(input);
    let onBehalfOf: string | undefined;
    if (input.on_behalf_of !== undefined) {
      let parsed: ReturnType<typeof parseActorId>;
      try {
        parsed = parseActorId(input.on_behalf_of);
      } catch {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Invalid on_behalf_of '${input.on_behalf_of}' (expected a human actor id 'human:<slug>')`,
          { field: "on_behalf_of", on_behalf_of: input.on_behalf_of },
        );
      }
      if (parsed.kind !== "human") {
        throw new LoredeskError(
          "INVALID_INPUT",
          `Invalid on_behalf_of '${input.on_behalf_of}' (expected a human actor id 'human:<slug>')`,
          { field: "on_behalf_of", on_behalf_of: input.on_behalf_of },
        );
      }
      onBehalfOf = parsed.id;
    }
    if (input.reassign !== undefined) parseActorId(input.reassign);
    if (typeof input.start_date === "string") {
      parseIsoCalendarDate(input.start_date, "start_date");
    }
    if (typeof input.due_date === "string") {
      parseIsoCalendarDate(input.due_date, "due_date");
    }
    if (input.sort_order !== undefined && input.sort_order !== null) {
      validateSortOrder(input.sort_order);
    }
    const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;
    const readAcl = hasReadRestrictions(options.acl) ? options.acl : null;
    await this.expireLeases();
    return this.#changes.transact(actor, "task", `update task ${input.id}`, async (scope) => {
      if (writeAcl !== null) {
        const idAccess = writeAcl.accessFor(input.id);
        if (idAccess === "none") {
          throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, { id: input.id });
        }
        if (idAccess === "read") {
          throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
            id: input.id,
          });
        }
      }
      const loaded = await loadTask(scope, input.id);
      if (writeAcl !== null) {
        const access = effectiveTaskAccess(writeAcl, input.id, loaded.task.project);
        if (access === "none") {
          throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, { id: input.id });
        }
        if (access === "read") {
          throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
            id: input.id,
          });
        }
      }
      const { holder, effective } = loaded;
      const effectiveActor = onBehalfOf ?? actor;
      const id = input.id;
      const title = loaded.current.row.title;
      const next: TaskState = { ...loaded.task, state: effective };
      const events: [string, Record<string, unknown>][] = [];
      const result: TaskUpdateResult = { id, state: effective };

      const assertAssigneeAllowed = () => {
        if (onBehalfOf !== undefined) {
          if (loaded.task.assignee !== onBehalfOf) {
            throw new LoredeskError(
              "NOT_ASSIGNED_TO_YOU",
              loaded.task.assignee !== undefined
                ? `${id} is assigned to ${loaded.task.assignee}`
                : `${id} is unassigned (not assigned to ${onBehalfOf})`,
              {
                id,
                assignee: loaded.task.assignee ?? null,
                on_behalf_of: onBehalfOf,
              },
            );
          }
        } else if (loaded.task.assignee !== undefined && loaded.task.assignee !== actor) {
          throw new LoredeskError(
            "NOT_ASSIGNED_TO_YOU",
            `${id} is assigned to ${loaded.task.assignee}`,
            {
              id,
              assignee: loaded.task.assignee,
            },
          );
        }
      };

      const assertLeaseAllowed = () => {
        if (holder !== undefined && holder !== effectiveActor && holder !== actor) {
          throw new LoredeskError("LEASE_HELD", `${id} is claimed by ${holder}`, {
            id,
            lease_owner: holder,
          });
        }
      };

      // Acting on behalf of a human is only allowed on tasks assigned to that human and not
      // leased by a third actor, for every mutation (comment-only and metadata updates included).
      if (onBehalfOf !== undefined) {
        assertAssigneeAllowed();
        assertLeaseAllowed();
      }

      const withOnBehalfOf = (payload: Record<string, unknown>): Record<string, unknown> =>
        onBehalfOf !== undefined ? { ...payload, on_behalf_of: onBehalfOf } : payload;

      if (input.result !== undefined && input.state !== "done") {
        throw new LoredeskError("INVALID_TRANSITION", "result is only accepted with state: done", {
          id,
        });
      }
      if (input.state !== undefined) {
        const directOnBehalfDone =
          input.state === "done" &&
          onBehalfOf !== undefined &&
          effective === "open" &&
          loaded.task.assignee === onBehalfOf;
        const action: TaskAction =
          input.state === "open"
            ? effective === "done"
              ? "reopen"
              : "release"
            : input.state === "done"
              ? directOnBehalfDone
                ? "done_on_behalf"
                : "done"
              : "cancel";
        if (
          action === "done" ||
          action === "done_on_behalf" ||
          action === "cancel" ||
          onBehalfOf !== undefined
        ) {
          assertAssigneeAllowed();
        }
        assertLeaseAllowed();
        next.state = transition(effective, action);
        if (action === "done" || action === "done_on_behalf") {
          // ASSUMPTION: a missing result is reported as INVALID_TRANSITION (no dedicated code).
          if (input.result === undefined || input.result.trim() === "") {
            throw new LoredeskError("INVALID_TRANSITION", "result is required when state = done", {
              id,
            });
          }
          next.result = input.result;
          delete next.proposed_closure;
          events.push(["task.done", withOnBehalfOf({ title, result: input.result })]);
        } else if (action === "cancel") {
          delete next.proposed_closure;
          events.push(["task.cancelled", withOnBehalfOf({ title })]);
        } else if (action === "reopen") {
          delete next.result;
          delete next.proposed_closure;
          events.push(["task.reopened", withOnBehalfOf({ title })]);
        } else {
          events.push(["task.released", withOnBehalfOf({ title })]);
        }
      }
      if (input.reassign !== undefined) {
        if (isFinished(next.state)) {
          throw new LoredeskError(
            "INVALID_TRANSITION",
            `Cannot reassign a task that is ${next.state}`,
            { id },
          );
        }
        assertAssigneeAllowed();
        assertLeaseAllowed();
        if (
          next.state === "claimed" &&
          holder !== undefined &&
          (holder === actor || holder === effectiveActor) &&
          input.reassign !== holder
        ) {
          // Handing off a claimed task releases the live lease so assignee and lease_owner stay consistent.
          next.state = transition(next.state, "release");
          events.push(["task.released", withOnBehalfOf({ title })]);
        }
        if (input.reassign !== loaded.task.assignee) {
          next.assignee = input.reassign;
          events.push([
            "task.assigned",
            withOnBehalfOf({
              title,
              assignee: input.reassign,
              previous: loaded.task.assignee ?? null,
            }),
          ]);
        }
      }

      let oldParent: string | undefined;
      let parentChanged = false;
      if (input.parent !== undefined) {
        if (input.parent === null) {
          if (loaded.task.parent !== undefined) {
            oldParent = loaded.task.parent;
            delete next.parent;
            parentChanged = true;
          }
        } else if (input.parent === loaded.task.parent) {
          if (readAcl !== null) {
            await loadVisibleTask(scope, input.parent, readAcl);
          }
        } else {
          if (input.parent === id) {
            throw new LoredeskError("INVALID_KIND", `${id} cannot be its own parent`, { id });
          }
          const newParent = await loadVisibleTask(scope, input.parent, readAcl);
          if (newParent.task.project !== loaded.task.project) {
            throw new LoredeskError(
              "INVALID_KIND",
              `Parent ${input.parent} belongs to a different project`,
              {
                id,
                parent: input.parent,
                project: loaded.task.project ?? null,
                parent_project: newParent.task.project ?? null,
              },
            );
          }
          const kinds = await loadProjectKinds(scope, loaded.task.project);
          assertValidParentKind(kinds, newParent.task.kind, loaded.task.kind);
          if (newParent.effective === "cancelled") {
            throw new LoredeskError(
              "INVALID_TRANSITION",
              `Cannot attach a child to a parent that is ${newParent.effective}`,
              { parent: input.parent, state: newParent.effective },
            );
          }
          oldParent = loaded.task.parent;
          next.parent = input.parent;
          parentChanged = true;
        }
      }

      if (input.depends_on_remove !== undefined || input.depends_on_add !== undefined) {
        // ASSUMPTION: when both are provided in one update, removals apply before additions.
        const deps = new Set(loaded.task.depends_on);
        for (const depId of input.depends_on_remove ?? []) {
          if (readAcl === null || (await isTaskReadable(scope, depId, readAcl))) {
            deps.delete(depId);
          }
        }
        for (const depId of input.depends_on_add ?? []) {
          if (depId === id) {
            throw new LoredeskError("CYCLE_DETECTED", `Task ${id} cannot depend on itself`, {
              id,
              depends_on: depId,
            });
          }
          await loadVisibleTask(scope, depId, readAcl);
          deps.add(depId);
        }
        next.depends_on = [...deps].sort();
      }

      if (input.refs_add !== undefined && input.refs_add.length > 0) {
        next.refs = mergeRefs(loaded.task.refs, input.refs_add);
      }

      if (input.start_date !== undefined || input.due_date !== undefined) {
        const nextStartDate =
          input.start_date === null
            ? undefined
            : input.start_date !== undefined
              ? input.start_date
              : loaded.task.start_date;
        const existingDueDate = loaded.task.due_date ?? extractCalendarDate(loaded.task.due);
        const nextDueDate =
          input.due_date === null
            ? undefined
            : input.due_date !== undefined
              ? input.due_date
              : existingDueDate;
        validateScheduleRange(nextStartDate, nextDueDate);
        if (input.start_date === null) {
          delete next.start_date;
        } else if (input.start_date !== undefined) {
          next.start_date = input.start_date;
        }
        if (input.due_date === null) {
          delete next.due_date;
          delete next.due;
        } else if (input.due_date !== undefined) {
          next.due_date = input.due_date;
          next.due = input.due_date;
        }
      }

      if (input.priority !== undefined) {
        if (!Number.isInteger(input.priority) || input.priority < 0 || input.priority > 3) {
          throw new LoredeskError(
            "INVALID_INPUT",
            `Invalid priority '${String(input.priority)}' (expected integer 0..3)`,
            { field: "priority" },
          );
        }
        next.priority = input.priority;
      }

      if (input.sort_order !== undefined) {
        if (input.sort_order === null) {
          delete next.sort_order;
        } else {
          next.sort_order = validateSortOrder(input.sort_order);
        }
      }

      let nextTags = [...loaded.current.state.tags];
      if (input.tags_remove !== undefined || input.tags_add !== undefined) {
        const toRemove = new Set(input.tags_remove ?? []);
        nextTags = nextTags.filter((tag) => !toRemove.has(tag));
        const seen = new Set(nextTags);
        for (const tag of input.tags_add ?? []) {
          const trimmed = tag.trim();
          if (trimmed !== "" && !seen.has(trimmed)) {
            seen.add(trimmed);
            nextTags.push(trimmed);
          }
        }
      }
      const tagsChanged = JSON.stringify(nextTags) !== JSON.stringify(loaded.current.state.tags);

      if (input.remind_at !== undefined || input.recur !== undefined) {
        const clearingRecurOnFinish =
          !isFinished(effective) &&
          (input.state === "done" || input.state === "cancelled") &&
          input.recur === null &&
          input.remind_at === undefined;
        if (isFinished(next.state) && !clearingRecurOnFinish) {
          throw new LoredeskError(
            "INVALID_TRANSITION",
            `Cannot update reminder or recurrence on a task that is ${next.state}`,
            { id },
          );
        }
        assertAssigneeAllowed();
        assertLeaseAllowed();
        if (input.remind_at === null) {
          delete next.remind_at;
        } else if (input.remind_at !== undefined) {
          if (parseTaskTime(input.remind_at) === undefined) {
            throw new LoredeskError(
              "INVALID_INPUT",
              `Invalid remind_at value: '${input.remind_at}' (expected ISO 8601 date YYYY-MM-DD or timestamp)`,
              { field: "remind_at" },
            );
          }
          // Keep the stored string as-is when the parsed instant is unchanged so notation-only
          // differences do not create a new revision or reset the reminder marker.
          if (loaded.task.remind_at !== input.remind_at) {
            const timeZone = await loadDeskTimezone(scope.tx);
            if (!sameTaskTime(loaded.task.remind_at, input.remind_at, timeZone)) {
              next.remind_at = input.remind_at;
            }
          }
        }
        if (input.recur === null) {
          delete next.recur;
        } else if (input.recur !== undefined) {
          parseRrule(input.recur, await loadDeskTimezone(scope.tx));
          next.recur = input.recur;
        }
      }

      if (
        next.recur !== undefined &&
        (input.remind_at !== undefined || input.recur !== undefined || input.due_date === null)
      ) {
        const dueMs = next.due !== undefined ? parseTaskTime(next.due) : undefined;
        const remindMs = next.remind_at !== undefined ? parseTaskTime(next.remind_at) : undefined;
        if (dueMs === undefined && remindMs === undefined) {
          throw new LoredeskError(
            "INVALID_INPUT",
            "Recurring tasks require a valid ISO 8601 due or remind_at anchor",
            { field: "recur" },
          );
        }
      }

      let extendedUntil: string | undefined;
      if (input.extend_lease_seconds !== undefined) {
        if (holder === undefined || next.state !== "claimed") {
          throw new LoredeskError("INVALID_TRANSITION", `${id} is not claimed`, { id });
        }
        if (holder !== actor) {
          throw new LoredeskError("LEASE_HELD", `${id} is claimed by ${holder}`, {
            id,
            lease_owner: holder,
          });
        }
        const base =
          loaded.row.lease_until !== null && loaded.row.lease_until > scope.now
            ? loaded.row.lease_until
            : scope.now;
        const wanted = addSeconds(base, clampLease(input.extend_lease_seconds));
        const cap = addSeconds(scope.now, MAX_LEASE_SECONDS);
        // ISO strings of one format compare in time order.
        extendedUntil = [wanted, cap].sort()[0];
      }

      if (!sameTask(loaded.task, next) || tagsChanged) {
        await scope.put(
          loaded.current.row.id,
          { ...loaded.current.state, tags: nextTags, task: next },
          next.state === "claimed" ? {} : { lease: null },
        );
      }
      if (extendedUntil !== undefined && next.state === "claimed") {
        await scope.setLease(id, { owner: actor, until: extendedUntil });
      }
      for (const [kind, payload] of events) await scope.event(kind, id, payload);
      if (input.comment !== undefined) {
        // ASSUMPTION: comments are events (task.commented), not part of the versioned body.
        await scope.event("task.commented", id, withOnBehalfOf({ title, comment: input.comment }));
      }

      result.state = next.state;
      const newlyFinished = isFinished(next.state) && !isFinished(effective);
      const newlyReopened = !isFinished(next.state) && isFinished(effective);
      if (newlyFinished) {
        const unblocked = await this.#handlePostCompletion(
          scope,
          id,
          loaded.current.state,
          next,
          readAcl,
          writeAcl,
        );
        if (unblocked !== undefined) {
          result.unblocked_parent = unblocked;
        }
      } else if (
        (newlyReopened || parentChanged) &&
        !isFinished(next.state) &&
        next.parent !== undefined
      ) {
        await reopenDoneAncestors(scope, next.parent, id, writeAcl);
      } else if (parentChanged && isFinished(next.state) && next.parent !== undefined) {
        await maybeAutoComplete(scope, next.parent, writeAcl);
      }
      if (oldParent !== undefined) {
        await maybeAutoComplete(scope, oldParent, writeAcl);
      }
      return result;
    });
  }

  /**
   * Atomically assigns sequential `sort_order` values (`start + index`) to a list of tasks
   * inside a single `ChangeService` transaction. Rejects empty arrays, duplicate IDs,
   * missing tasks, or ACL-denied tasks with full rollback.
   */
  async taskReorder(
    actor: string,
    input: TaskReorderInput,
    options: { acl?: AclView | null } = {},
  ): Promise<TaskReorderResult> {
    parseActorId(actor);
    if (!Array.isArray(input.task_ids) || input.task_ids.length === 0) {
      throw new LoredeskError("INVALID_INPUT", "task_ids must be a non-empty array of task ids", {
        field: "task_ids",
      });
    }
    const start = input.start !== undefined ? validateSortOrder(input.start, "start") : 0;
    if (start + input.task_ids.length - 1 > MAX_SORT_ORDER) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `start + task_ids.length - 1 exceeds maximum signed 32-bit integer (${MAX_SORT_ORDER})`,
        { field: "start", min: MIN_SORT_ORDER, max: MAX_SORT_ORDER },
      );
    }
    const normalizedIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of input.task_ids) {
      if (typeof rawId !== "string" || rawId.trim() === "") {
        throw new LoredeskError(
          "INVALID_INPUT",
          "Every entry in task_ids must be a non-empty string",
          {
            field: "task_ids",
          },
        );
      }
      const id = normalizeTaskId(rawId);
      if (seen.has(id)) {
        throw new LoredeskError("INVALID_INPUT", `Duplicate task id '${id}' in task_ids`, {
          field: "task_ids",
          id,
        });
      }
      seen.add(id);
      normalizedIds.push(id);
    }

    const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;
    await this.expireLeases();
    return this.#changes.transact(actor, "task", "reorder tasks", async (scope) => {
      if (scope.tx.dialect === "postgres") {
        // Lock task rows in deterministic id order to avoid deadlocks under concurrent reorders.
        for (const id of [...normalizedIds].sort()) {
          await this.#lockTaskForUpdate(scope, id);
        }
      }

      const loadedTasks: LoadedTask[] = [];
      for (const id of normalizedIds) {
        if (writeAcl !== null) {
          const idAccess = writeAcl.accessFor(id);
          if (idAccess === "none") {
            throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
          }
          if (idAccess === "read") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${id}'`, { id });
          }
        }
        const loaded = await loadTask(scope, id);
        if (writeAcl !== null) {
          const access = effectiveTaskAccess(writeAcl, id, loaded.task.project);
          if (access === "none") {
            throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
          }
          if (access === "read") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${id}'`, { id });
          }
        }
        loadedTasks.push(loaded);
      }

      const reordered: TaskReorderItem[] = [];
      for (let i = 0; i < normalizedIds.length; i += 1) {
        const id = normalizedIds[i] as string;
        const loaded = loadedTasks[i] as LoadedTask;
        const sortOrder = start + i;
        let version = loaded.current.row.version;
        if (loaded.task.sort_order !== sortOrder) {
          const next: TaskState = {
            ...loaded.task,
            state: loaded.effective,
            sort_order: sortOrder,
          };
          version = await putTask(
            scope,
            loaded.current,
            next,
            loaded.effective === "claimed" ? undefined : null,
          );
          await scope.event("task.reordered", id, {
            title: loaded.current.row.title,
            sort_order: sortOrder,
          });
        }
        reordered.push({ id, sort_order: sortOrder, version });
      }

      return { reordered };
    });
  }

  /**
   * Stores a pending closure proposal on an open/claimed/blocked task assigned to a `human:*`
   * actor without changing its state or lease. Intended for AI agents proposing completion
   * for human 1-click or CLI approval.
   */
  async taskProposeDone(
    actor: string,
    input: TaskProposeDoneInput,
    options: { acl?: AclView | null; uiBaseUrl?: string } = {},
  ): Promise<TaskProposeDoneResult> {
    parseActorId(actor);
    const trimmedResult = input.result.trim();
    if (trimmedResult === "") {
      throw new LoredeskError("INVALID_INPUT", "result must be a non-empty string", {
        field: "result",
      });
    }
    const trimmedComment =
      input.comment !== undefined && input.comment.trim() !== "" ? input.comment.trim() : undefined;
    const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;
    await this.expireLeases();
    return this.#changes.transact(
      actor,
      "task",
      `propose closure for task ${input.id}`,
      async (scope) => {
        if (writeAcl !== null) {
          const idAccess = writeAcl.accessFor(input.id);
          if (idAccess === "none") {
            throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, {
              id: input.id,
            });
          }
          if (idAccess === "read") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
              id: input.id,
            });
          }
        }
        await this.#lockTaskForUpdate(scope, input.id);
        const loaded = await loadTask(scope, input.id);
        if (writeAcl !== null) {
          const access = effectiveTaskAccess(writeAcl, input.id, loaded.task.project);
          if (access === "none") {
            throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, {
              id: input.id,
            });
          }
          if (access === "read") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
              id: input.id,
            });
          }
        }
        if (isFinished(loaded.effective)) {
          throw new LoredeskError(
            "INVALID_TRANSITION",
            `Cannot propose closure for a task that is ${loaded.effective}`,
            { id: input.id, state: loaded.effective },
          );
        }
        if (
          loaded.task.assignee === undefined ||
          parseActorId(loaded.task.assignee).kind !== "human"
        ) {
          throw new LoredeskError(
            "INVALID_INPUT",
            "task_propose_done can only be used on tasks assigned to a human:* actor",
            { id: input.id, assignee: loaded.task.assignee ?? null },
          );
        }

        const proposal: ProposedClosure = {
          result: trimmedResult,
          ...(trimmedComment !== undefined ? { comment: trimmedComment } : {}),
          proposed_by: actor,
          proposed_at: scope.now,
        };
        const next: TaskState = {
          ...loaded.task,
          state: loaded.effective,
          proposed_closure: proposal,
        };
        const version = await scope.put(loaded.current.row.id, {
          ...loaded.current.state,
          task: next,
        });
        await scope.event("task.done_proposed", input.id, {
          title: loaded.current.row.title,
          proposed_by: actor,
          assignee: loaded.task.assignee,
          result: proposal.result,
          ...(proposal.comment !== undefined ? { comment: proposal.comment } : {}),
        });

        const baseUrl = (options.uiBaseUrl?.trim() || "http://127.0.0.1:4747").replace(/\/+$/, "");
        return {
          id: input.id,
          state: loaded.effective,
          proposed_closure: proposal,
          version,
          cli_hint: `loredesk task approve ${input.id}`,
          ui_url: `${baseUrl}/tasks?selected=${input.id}`,
        };
      },
    );
  }

  /**
   * Approves a pending closure proposal and transitions the task to `done`.
   * Restricted strictly to `human:*` actors (fail-closed `NOT_ASSIGNED_TO_YOU`).
   */
  async taskApproveClosure(
    actor: string,
    input: TaskApproveClosureInput,
    options: { acl?: AclView | null } = {},
  ): Promise<TaskApproveClosureResult> {
    if (parseActorId(actor).kind !== "human") {
      throw new LoredeskError(
        "NOT_ASSIGNED_TO_YOU",
        "Only human actors can approve a proposed task closure",
        { id: input.id, actor },
      );
    }
    let resultOverride: string | undefined;
    if (input.result !== undefined) {
      resultOverride = input.result.trim();
      if (resultOverride === "") {
        throw new LoredeskError("INVALID_INPUT", "result must be a non-empty string", {
          field: "result",
        });
      }
    }
    const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;
    const readAcl = hasReadRestrictions(options.acl) ? options.acl : null;
    await this.expireLeases();
    return this.#changes.transact(
      actor,
      "task",
      `approve closure for task ${input.id}`,
      async (scope) => {
        if (writeAcl !== null) {
          const idAccess = writeAcl.accessFor(input.id);
          if (idAccess === "none") {
            throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, {
              id: input.id,
            });
          }
          if (idAccess === "read") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
              id: input.id,
            });
          }
        }
        await this.#lockTaskForUpdate(scope, input.id);
        const loaded = await loadTask(scope, input.id);
        if (writeAcl !== null) {
          const access = effectiveTaskAccess(writeAcl, input.id, loaded.task.project);
          if (access === "none") {
            throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, {
              id: input.id,
            });
          }
          if (access === "read") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
              id: input.id,
            });
          }
        }
        if (isFinished(loaded.effective)) {
          throw new LoredeskError(
            "INVALID_TRANSITION",
            `Cannot approve closure for a task that is ${loaded.effective}`,
            { id: input.id, state: loaded.effective },
          );
        }
        const proposal = loaded.task.proposed_closure;
        if (proposal === undefined) {
          throw new LoredeskError(
            "INVALID_TRANSITION",
            `Task ${input.id} has no pending closure proposal`,
            { id: input.id },
          );
        }
        if (loaded.task.assignee !== undefined && loaded.task.assignee !== actor) {
          throw new LoredeskError(
            "NOT_ASSIGNED_TO_YOU",
            `${input.id} is assigned to ${loaded.task.assignee}`,
            { id: input.id, assignee: loaded.task.assignee },
          );
        }
        if (loaded.holder !== undefined && loaded.holder !== actor) {
          throw new LoredeskError("LEASE_HELD", `${input.id} is claimed by ${loaded.holder}`, {
            id: input.id,
            lease_owner: loaded.holder,
          });
        }

        const nextState = transition(loaded.effective, "done_human");
        const finalResult = resultOverride ?? proposal.result;
        const finalComment =
          input.comment !== undefined ? input.comment.trim() || undefined : proposal.comment;
        const next: TaskState = {
          ...loaded.task,
          state: nextState,
          result: finalResult,
        };
        delete next.proposed_closure;

        const version = await scope.put(
          loaded.current.row.id,
          { ...loaded.current.state, task: next },
          { lease: null },
        );
        const title = loaded.current.row.title;
        await scope.event("task.closure_approved", input.id, {
          title,
          proposed_by: proposal.proposed_by,
          approved_by: actor,
          result: finalResult,
          ...(finalComment !== undefined ? { comment: finalComment } : {}),
        });
        await scope.event("task.done", input.id, {
          title,
          proposed_by: proposal.proposed_by,
          approved_by: actor,
          result: finalResult,
        });
        if (finalComment !== undefined) {
          await scope.event("task.commented", input.id, {
            title,
            comment: finalComment,
          });
        }

        const unblockedParent = await this.#handlePostCompletion(
          scope,
          input.id,
          loaded.current.state,
          next,
          readAcl,
          writeAcl,
        );
        return {
          id: input.id,
          state: "done",
          result: finalResult,
          ...(finalComment !== undefined ? { comment: finalComment } : {}),
          approved_by: actor,
          proposed_by: proposal.proposed_by,
          version,
          ...(unblockedParent !== undefined ? { unblocked_parent: unblockedParent } : {}),
        };
      },
    );
  }

  /**
   * Dismisses a pending closure proposal while leaving the task open/claimed/blocked.
   * Restricted strictly to `human:*` actors (fail-closed `NOT_ASSIGNED_TO_YOU`).
   */
  async taskDismissClosure(
    actor: string,
    input: TaskDismissClosureInput,
    options: { acl?: AclView | null } = {},
  ): Promise<TaskDismissClosureResult> {
    if (parseActorId(actor).kind !== "human") {
      throw new LoredeskError(
        "NOT_ASSIGNED_TO_YOU",
        "Only human actors can dismiss a proposed task closure",
        { id: input.id, actor },
      );
    }
    const trimmedReason =
      input.reason !== undefined && input.reason.trim() !== "" ? input.reason.trim() : undefined;
    const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;
    await this.expireLeases();
    return this.#changes.transact(
      actor,
      "task",
      `dismiss closure for task ${input.id}`,
      async (scope) => {
        if (writeAcl !== null) {
          const idAccess = writeAcl.accessFor(input.id);
          if (idAccess === "none") {
            throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, {
              id: input.id,
            });
          }
          if (idAccess === "read") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
              id: input.id,
            });
          }
        }
        await this.#lockTaskForUpdate(scope, input.id);
        const loaded = await loadTask(scope, input.id);
        if (writeAcl !== null) {
          const access = effectiveTaskAccess(writeAcl, input.id, loaded.task.project);
          if (access === "none") {
            throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, {
              id: input.id,
            });
          }
          if (access === "read") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
              id: input.id,
            });
          }
        }
        if (isFinished(loaded.effective)) {
          throw new LoredeskError(
            "INVALID_TRANSITION",
            `Cannot dismiss closure for a task that is ${loaded.effective}`,
            { id: input.id, state: loaded.effective },
          );
        }
        const proposal = loaded.task.proposed_closure;
        if (proposal === undefined) {
          throw new LoredeskError(
            "INVALID_TRANSITION",
            `Task ${input.id} has no pending closure proposal`,
            { id: input.id },
          );
        }
        if (loaded.task.assignee !== undefined && loaded.task.assignee !== actor) {
          throw new LoredeskError(
            "NOT_ASSIGNED_TO_YOU",
            `${input.id} is assigned to ${loaded.task.assignee}`,
            { id: input.id, assignee: loaded.task.assignee },
          );
        }

        const next: TaskState = { ...loaded.task, state: loaded.effective };
        delete next.proposed_closure;
        const version = await scope.put(loaded.current.row.id, {
          ...loaded.current.state,
          task: next,
        });
        const title = loaded.current.row.title;
        await scope.event("task.closure_dismissed", input.id, {
          title,
          proposed_by: proposal.proposed_by,
          dismissed_by: actor,
          ...(trimmedReason !== undefined ? { reason: trimmedReason } : {}),
        });
        if (trimmedReason !== undefined) {
          await scope.event("task.commented", input.id, {
            title,
            comment: trimmedReason,
          });
        }

        return {
          id: input.id,
          state: loaded.effective,
          dismissed_by: actor,
          proposed_by: proposal.proposed_by,
          version,
        };
      },
    );
  }

  /**
   * Directly completes an open or claimed task as a `human:*` actor (`loredesk task done`).
   * If a pending closure proposal exists, its result is reused unless overridden and
   * `task.closure_approved` is emitted alongside `task.done`.
   */
  async taskCompleteHuman(
    actor: string,
    input: TaskCompleteHumanInput,
    options: { acl?: AclView | null } = {},
  ): Promise<TaskCompleteHumanResult> {
    if (parseActorId(actor).kind !== "human") {
      throw new LoredeskError(
        "NOT_ASSIGNED_TO_YOU",
        "Only human actors can complete a task with task done",
        { id: input.id, actor },
      );
    }
    let resultOverride: string | undefined;
    if (input.result !== undefined) {
      resultOverride = input.result.trim();
      if (resultOverride === "") {
        throw new LoredeskError("INVALID_INPUT", "result must be a non-empty string", {
          field: "result",
        });
      }
    }
    const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;
    const readAcl = hasReadRestrictions(options.acl) ? options.acl : null;
    await this.expireLeases();
    return this.#changes.transact(actor, "task", `complete task ${input.id}`, async (scope) => {
      if (writeAcl !== null) {
        const idAccess = writeAcl.accessFor(input.id);
        if (idAccess === "none") {
          throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, {
            id: input.id,
          });
        }
        if (idAccess === "read") {
          throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
            id: input.id,
          });
        }
      }
      await this.#lockTaskForUpdate(scope, input.id);
      const loaded = await loadTask(scope, input.id);
      if (writeAcl !== null) {
        const access = effectiveTaskAccess(writeAcl, input.id, loaded.task.project);
        if (access === "none") {
          throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, {
            id: input.id,
          });
        }
        if (access === "read") {
          throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
            id: input.id,
          });
        }
      }
      if (isFinished(loaded.effective)) {
        throw new LoredeskError(
          "INVALID_TRANSITION",
          `Cannot complete a task that is ${loaded.effective}`,
          { id: input.id, state: loaded.effective },
        );
      }
      if (loaded.task.assignee !== undefined && loaded.task.assignee !== actor) {
        throw new LoredeskError(
          "NOT_ASSIGNED_TO_YOU",
          `${input.id} is assigned to ${loaded.task.assignee}`,
          { id: input.id, assignee: loaded.task.assignee },
        );
      }
      if (loaded.holder !== undefined && loaded.holder !== actor) {
        throw new LoredeskError("LEASE_HELD", `${input.id} is claimed by ${loaded.holder}`, {
          id: input.id,
          lease_owner: loaded.holder,
        });
      }

      const nextState = transition(loaded.effective, "done_human");
      const pendingProposal = loaded.task.proposed_closure;
      const finalResult = resultOverride ?? pendingProposal?.result ?? "Done";
      const next: TaskState = {
        ...loaded.task,
        state: nextState,
        result: finalResult,
      };
      delete next.proposed_closure;

      const version = await scope.put(
        loaded.current.row.id,
        { ...loaded.current.state, task: next },
        { lease: null },
      );
      const title = loaded.current.row.title;
      if (pendingProposal !== undefined) {
        await scope.event("task.closure_approved", input.id, {
          title,
          proposed_by: pendingProposal.proposed_by,
          approved_by: actor,
          result: finalResult,
        });
      }
      await scope.event("task.done", input.id, {
        title,
        result: finalResult,
        ...(pendingProposal !== undefined
          ? { proposed_by: pendingProposal.proposed_by, approved_by: actor }
          : {}),
      });

      const unblockedParent = await this.#handlePostCompletion(
        scope,
        input.id,
        loaded.current.state,
        next,
        readAcl,
        writeAcl,
      );
      return {
        id: input.id,
        state: "done",
        result: finalResult,
        completed_by: actor,
        ...(pendingProposal !== undefined ? { proposed_by: pendingProposal.proposed_by } : {}),
        version,
        ...(unblockedParent !== undefined ? { unblocked_parent: unblockedParent } : {}),
      };
    });
  }

  /** Returns the pending closure proposal (or null) for a task, honoring ACL read & redaction. */
  async getTaskProposal(
    id: string,
    options: { acl?: AclView | null } = {},
  ): Promise<TaskProposalResult> {
    await expireExpiredLeases(this.#changes);
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    return this.#changes.readOnly(async (db, now) => {
      if (acl !== null && !acl.canRead(id)) {
        throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
      }
      const conceptRow = await db.get<{ id: string; version: number }>(
        "SELECT id, version FROM concepts WHERE id = ?",
        [id],
      );
      const taskRow = conceptRow ? await loadTaskRow(db, id) : undefined;
      if (!conceptRow || !taskRow) {
        throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
      }
      if (acl !== null && !canReadTask(acl, id, taskRow.project_id)) {
        throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
      }

      const rev = await db.get<{ snapshot: string | null }>(
        "SELECT snapshot FROM concept_revisions WHERE concept_id = ? AND version = ?",
        [id, conceptRow.version],
      );
      let proposal = extractProposedClosureFromSnapshot(rev?.snapshot);
      if (
        proposal !== undefined &&
        acl !== null &&
        effectiveTaskAccess(acl, id, taskRow.project_id) === "read"
      ) {
        const visibility = await loadCurrentAclVisibility(db, acl);
        const bodyRedactor = await loadCurrentAclBodyRedactor(db, acl, visibility);
        if (bodyRedactor !== undefined) {
          proposal = {
            result: bodyRedactor.redactText(proposal.result),
            ...(proposal.comment !== undefined
              ? { comment: bodyRedactor.redactText(proposal.comment) }
              : {}),
            proposed_by: proposal.proposed_by,
            proposed_at: proposal.proposed_at,
          };
        }
      }

      const live = leaseLive(taskRow, now);
      const effective: TaskStateName =
        taskRow.state === "claimed" && !live ? "open" : taskRow.state;
      return {
        id,
        state: effective,
        ...(taskRow.assignee !== null ? { assignee: taskRow.assignee } : {}),
        proposed_closure: proposal ?? null,
      };
    });
  }

  async #lockTaskForUpdate(scope: ChangeScope, id: string): Promise<void> {
    if (scope.tx.dialect === "postgres") {
      await scope.tx.get<{ concept_id: string }>(
        "SELECT concept_id FROM tasks WHERE concept_id = ? FOR UPDATE",
        [id],
      );
      await scope.tx.get<{ id: string }>("SELECT id FROM concepts WHERE id = ? FOR UPDATE", [id]);
    }
  }

  async #handlePostCompletion(
    scope: ChangeScope,
    id: string,
    previousConcept: ConceptState,
    completedTask: TaskState,
    readAcl: AclView | null,
    writeAcl: AclView | null = readAcl,
  ): Promise<string | undefined> {
    const unblocked = await onTaskFinished(scope, id, completedTask, writeAcl);
    const visibleUnblocked =
      unblocked !== undefined && (await isTaskReadable(scope, unblocked, readAcl))
        ? unblocked
        : undefined;
    if (completedTask.state === "done" && completedTask.recur !== undefined) {
      await this.#spawnNextRecurrence(scope, id, previousConcept, completedTask);
    }
    return visibleUnblocked;
  }

  /**
   * Atomically reassigns or releases a task lease inside a single transaction with
   * strict concurrency serialization (SQLite BEGIN IMMEDIATE + PG SELECT ... FOR UPDATE)
   * and optimistic concurrency guards (expected_lease_owner, expected_version).
   */
  async taskHandoff(
    actor: string,
    input: TaskHandoffInput,
    options: { acl?: AclView | null } = {},
  ): Promise<TaskHandoffResult> {
    const actorRef = parseActorId(actor);
    if (input.action !== "reassign" && input.action !== "release") {
      throw new LoredeskError(
        "INVALID_ARGUMENT",
        `Invalid handoff action '${String(input.action)}' (expected 'reassign' or 'release')`,
        { field: "action" },
      );
    }

    let toActor: string | undefined;
    if (input.action === "reassign") {
      if (typeof input.to_actor !== "string" || input.to_actor.trim() === "") {
        throw new LoredeskError(
          "INVALID_ARGUMENT",
          "to_actor is required when action is 'reassign'",
          { field: "to_actor" },
        );
      }
      try {
        toActor = parseActorId(input.to_actor).id;
      } catch {
        throw new LoredeskError(
          "INVALID_ARGUMENT",
          `Invalid to_actor '${input.to_actor}' (expected 'agent:<slug>' or 'human:<slug>')`,
          { field: "to_actor", value: input.to_actor },
        );
      }
    }

    const note =
      typeof input.note === "string" && input.note.trim() !== "" ? input.note.trim() : undefined;
    const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;

    return this.#changes.transact(
      actorRef.id,
      "task",
      input.action === "reassign"
        ? `handoff task ${input.id} to ${toActor}`
        : `release task ${input.id}`,
      async (scope) => {
        if (writeAcl !== null && writeAcl.accessFor(input.id) === "none") {
          throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, { id: input.id });
        }

        if (scope.tx.dialect === "postgres") {
          await scope.tx.get<{ concept_id: string }>(
            "SELECT concept_id FROM tasks WHERE concept_id = ? FOR UPDATE",
            [input.id],
          );
          await scope.tx.get<{ id: string }>("SELECT id FROM concepts WHERE id = ? FOR UPDATE", [
            input.id,
          ]);
        }

        const current = await scope.load(input.id);
        const row = current?.state.task ? await loadTaskRow(scope.tx, input.id) : undefined;
        if (!current?.state.task || !row) {
          throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, { id: input.id });
        }

        if (writeAcl !== null) {
          const access = effectiveTaskAccess(writeAcl, input.id, current.state.task.project);
          if (access === "none") {
            throw new LoredeskError("NOT_FOUND", `Task ${input.id} does not exist`, {
              id: input.id,
            });
          }
          if (access === "read") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
              id: input.id,
            });
          }
        }

        const currentLeaseOwner = row.lease_owner;
        const currentState = row.state;
        const currentVersion = current.row.version;
        const updatedAt = current.row.updated_at;

        if (
          input.expected_lease_owner !== undefined &&
          currentLeaseOwner !== input.expected_lease_owner
        ) {
          throw new LoredeskError(
            "HANDOFF_CONFLICT",
            `Task ${input.id} lease owner changed (expected ${String(input.expected_lease_owner)}, found ${String(currentLeaseOwner)})`,
            {
              id: input.id,
              current_lease_owner: currentLeaseOwner,
              current_state: currentState,
              current_version: currentVersion,
              updated_at: updatedAt,
            },
          );
        }

        if (input.expected_version !== undefined && currentVersion !== input.expected_version) {
          throw new LoredeskError(
            "HANDOFF_CONFLICT",
            `Task ${input.id} version changed (expected ${input.expected_version}, found ${currentVersion})`,
            {
              id: input.id,
              current_lease_owner: currentLeaseOwner,
              current_state: currentState,
              current_version: currentVersion,
              updated_at: updatedAt,
            },
          );
        }

        const title = current.row.title;
        const nextTask: TaskState = { ...current.state.task };

        if (input.action === "reassign") {
          const target = toActor as string;
          const nextState = transition(currentState, "handoff_reassign");
          if (target === currentLeaseOwner) {
            throw new LoredeskError(
              "INVALID_ARGUMENT",
              `Task ${input.id} is already held by ${target}`,
              { id: input.id, to_actor: target },
            );
          }
          const seconds = clampLease(input.lease_seconds);
          const lease = { owner: target, until: addSeconds(scope.now, seconds) };
          nextTask.state = nextState;
          nextTask.assignee = target;

          const version = await scope.put(
            input.id,
            { ...current.state, task: nextTask },
            { lease },
          );
          const eventPayload: Record<string, unknown> = {
            title,
            from_actor: currentLeaseOwner,
            to_actor: target,
            by: actorRef.id,
          };
          if (note !== undefined) eventPayload.note = note;
          await scope.event("task.handed_off", input.id, eventPayload);
          if (note !== undefined) {
            await scope.event("task.commented", input.id, { title, comment: note });
          }

          return {
            id: input.id,
            action: "reassign",
            state: nextState,
            previous_lease_owner: currentLeaseOwner,
            lease_owner: target,
            lease_until: lease.until,
            assignee: target,
            version,
            updated_at: scope.now,
          };
        }

        const nextState = transition(currentState, "handoff_release");
        nextTask.state = nextState;
        if (input.to_actor === null) {
          delete nextTask.assignee;
        }
        const version = await scope.put(
          input.id,
          { ...current.state, task: nextTask },
          { lease: null },
        );
        const eventPayload: Record<string, unknown> = {
          title,
          previous_owner: currentLeaseOwner,
          by: actorRef.id,
        };
        if (note !== undefined) eventPayload.reason = note;
        await scope.event("task.released", input.id, eventPayload);
        if (note !== undefined) {
          await scope.event("task.commented", input.id, { title, comment: note });
        }

        return {
          id: input.id,
          action: "release",
          state: nextState,
          previous_lease_owner: currentLeaseOwner,
          lease_owner: null,
          lease_until: null,
          assignee: nextTask.assignee ?? null,
          version,
          updated_at: scope.now,
        };
      },
    );
  }

  /** Lists tasks with optional filters, finalising any expired leases first. */
  async listTasks(
    query: ListTasksQuery = {},
    options: { acl?: AclView | null; actor?: string } = {},
  ): Promise<TaskListItem[]> {
    return (await this.listTasksPage(query, options)).tasks;
  }

  /**
   * Lists a single paginated page of tasks with accurate filtered `total`, `has_more`,
   * and opaque `next_cursor`, finalising any expired leases first.
   */
  async listTasksPage(
    query: ListTasksQuery = {},
    options: { acl?: AclView | null; actor?: string } = {},
  ): Promise<ListTasksOutput> {
    validateTaskFilterDates(query);
    validateTaskQuery(query.q);
    const { tab, tabActor, includeTabCounts } = resolveTaskTabOptions(query, options.actor);
    const normalizedQuery = normalizeTaskQuery(query.q);
    const startOffset = resolveTaskListOffset(query);
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 100), 1), 500);
    await expireExpiredLeases(this.#changes);
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    return this.#changes.readOnly(async (db, now) => {
      const visibility = acl ? await loadCurrentAclVisibility(db, acl) : undefined;
      if (
        visibility &&
        ((query.project !== undefined &&
          query.project !== TASK_FILTER_NONE &&
          !visibility.canReadId(query.project)) ||
          (query.parent !== undefined && !visibility.canReadId(query.parent)) ||
          (query.blocks !== undefined && !visibility.canReadId(query.blocks)))
      ) {
        return {
          tasks: [],
          total: 0,
          has_more: false,
          ...(includeTabCounts ? { tab_counts: emptyTaskTabCounts() } : {}),
        };
      }

      const [timeZone, bodyRedactor, allRows] = await Promise.all([
        loadDeskTimezone(db),
        acl ? loadCurrentAclBodyRedactor(db, acl, visibility) : Promise.resolve(undefined),
        db.all<
          TaskRow & {
            title: string | null;
            body: string;
            tags: string;
            updated_at: string;
            snapshot: string | null;
          }
        >(
          `SELECT t.*, c.title, c.body, c.tags, c.updated_at, r.snapshot
           FROM tasks t
           JOIN concepts c ON c.id = t.concept_id
           LEFT JOIN concept_revisions r ON r.concept_id = t.concept_id AND r.version = c.version
           ORDER BY t.sort_order IS NULL ASC, t.sort_order ASC, t.priority ASC, t.due_at IS NULL ASC, t.due_at ASC, c.updated_at DESC, t.concept_id ASC`,
        ),
      ]);
      const today = todayCalendarDate(now, timeZone);

      const visibleEntries = allRows
        .filter((row) => !acl || canReadTask(acl, row.concept_id, row.project_id))
        .map((row) => {
          const live = leaseLive(row, now);
          const effectiveState: TaskStateName =
            row.state === "claimed" && !live ? "open" : row.state;
          const isReadOnlyTask =
            bodyRedactor !== undefined &&
            effectiveTaskAccess(acl, row.concept_id, row.project_id) === "read";
          const rawTags = JSON.parse(row.tags) as string[];
          const tags = isReadOnlyTask
            ? rawTags.map((tag) => bodyRedactor.redactText(tag))
            : rawTags;
          const title =
            row.title !== null
              ? isReadOnlyTask
                ? bodyRedactor.redactText(row.title)
                : row.title
              : undefined;
          const body = isReadOnlyTask
            ? bodyRedactor.redactBody(row.body, row.concept_id)
            : row.body;
          const rawProposal = extractProposedClosureFromSnapshot(row.snapshot);
          const result =
            row.result !== null
              ? isReadOnlyTask
                ? bodyRedactor.redactBody(row.result, row.concept_id)
                : row.result
              : undefined;
          const proposedClosure: ProposedClosure | undefined =
            rawProposal !== undefined && isReadOnlyTask
              ? {
                  result: bodyRedactor.redactBody(rawProposal.result, row.concept_id),
                  ...(rawProposal.comment !== undefined
                    ? { comment: bodyRedactor.redactBody(rawProposal.comment, row.concept_id) }
                    : {}),
                  proposed_by: rawProposal.proposed_by,
                  proposed_at: rawProposal.proposed_at,
                }
              : rawProposal;
          const startDate = row.start_date ?? undefined;
          const dueDate = row.due_at !== null ? extractCalendarDate(row.due_at) : undefined;
          return {
            id: row.concept_id,
            row,
            live,
            effectiveState,
            title,
            body,
            tags,
            result,
            proposed_closure: proposedClosure,
            start_date: startDate,
            due_date: dueDate,
          };
        });

      const visibleById = new Map(visibleEntries.map((entry) => [entry.id, entry]));
      const childrenByParent = new Map<string, (typeof visibleEntries)[number][]>();
      const childStatesByParent = new Map<string, TaskStateName[]>();
      const activeBlockersByTarget = new Map<string, { assignee?: string }[]>();

      for (const entry of visibleEntries) {
        if (entry.row.parent_id !== null && visibleById.has(entry.row.parent_id)) {
          let kids = childrenByParent.get(entry.row.parent_id);
          if (!kids) {
            kids = [];
            childrenByParent.set(entry.row.parent_id, kids);
          }
          kids.push(entry);

          let states = childStatesByParent.get(entry.row.parent_id);
          if (!states) {
            states = [];
            childStatesByParent.set(entry.row.parent_id, states);
          }
          states.push(entry.effectiveState);
        }
        if (entry.row.blocks !== null && !isFinished(entry.effectiveState)) {
          let blockers = activeBlockersByTarget.get(entry.row.blocks);
          if (!blockers) {
            blockers = [];
            activeBlockersByTarget.set(entry.row.blocks, blockers);
          }
          blockers.push(entry.row.assignee !== null ? { assignee: entry.row.assignee } : {});
        }
      }

      const matched: Array<{
        entry: (typeof visibleEntries)[number];
        schedule: ReturnType<typeof computeDerivedSchedule>;
        rank: number;
      }> = [];
      const tabCounts: TaskTabCounts | undefined = includeTabCounts
        ? emptyTaskTabCounts()
        : undefined;
      const queryWithoutAssignee =
        query.assignee !== undefined ? { ...query, assignee: undefined } : query;

      for (const entry of visibleEntries) {
        const { row, effectiveState } = entry;
        if (query.project !== undefined) {
          if (query.project === TASK_FILTER_NONE) {
            if (row.project_id !== null) continue;
          } else if (row.project_id !== query.project) {
            continue;
          }
        }
        if (query.kind !== undefined && row.kind !== query.kind) continue;
        if (query.parent !== undefined && row.parent_id !== query.parent) continue;
        if (query.blocks !== undefined && row.blocks !== query.blocks) continue;
        if (query.state !== undefined && effectiveState !== query.state) continue;
        if (
          query.has_proposal !== undefined &&
          (entry.proposed_closure !== undefined) !== query.has_proposal
        ) {
          continue;
        }

        const descendantDates = collectDescendantScheduleDates(entry.id, childrenByParent);
        const schedule = computeDerivedSchedule({
          ...(entry.start_date !== undefined ? { start_date: entry.start_date } : {}),
          ...(entry.due_date !== undefined ? { due_date: entry.due_date } : {}),
          state: effectiveState,
          today,
          descendantDates,
        });
        const blockedOnHuman = isTaskBlockedOnHuman(
          {
            state: effectiveState,
            ...(row.assignee !== null ? { assignee: row.assignee } : {}),
          },
          activeBlockersByTarget.get(entry.id),
        );
        const filterable = {
          id: entry.id,
          ...(entry.title !== undefined ? { title: entry.title } : {}),
          body: entry.body,
          state: effectiveState,
          ready: row.ready === 1,
          ...(row.assignee !== null ? { assignee: row.assignee } : {}),
          priority: row.priority,
          tags: entry.tags,
          ...(entry.due_date !== undefined ? { due_date: entry.due_date } : {}),
          schedule,
          blocked_on_human: blockedOnHuman,
        };
        if (!matchesTaskFilter(filterable, queryWithoutAssignee)) continue;
        const matchesAssignee =
          query.assignee === undefined ||
          matchesTaskFilter(filterable, { assignee: query.assignee });
        const tabSubject = {
          state: effectiveState,
          ...(row.assignee !== null ? { assignee: row.assignee } : {}),
          created_by: row.created_by,
        };
        if (tabCounts !== undefined) {
          // Per spec §2.5: assignee filter is ignored for needs_you, applied to all other tabs.
          if (matchesTaskTab(tabSubject, "needs_you", tabActor)) {
            tabCounts.needs_you += 1;
          }
          if (matchesAssignee) {
            tabCounts.all += 1;
            if (matchesTaskTab(tabSubject, "waiting_on_agents", tabActor)) {
              tabCounts.waiting_on_agents += 1;
            }
            if (matchesTaskTab(tabSubject, "created_by_me", tabActor)) {
              tabCounts.created_by_me += 1;
            }
            if (matchesTaskTab(tabSubject, "done", tabActor)) {
              tabCounts.done += 1;
            }
          }
        }
        if (tab === "needs_you") {
          if (!matchesTaskTab(tabSubject, "needs_you", tabActor)) continue;
        } else {
          if (!matchesAssignee) continue;
          if (tab !== undefined && !matchesTaskTab(tabSubject, tab, tabActor)) continue;
        }
        const rank =
          normalizedQuery !== undefined && query.q !== undefined
            ? computeTaskQueryRank(filterable, query.q)
            : 0;
        matched.push({ entry, schedule, rank });
      }

      if (normalizedQuery !== undefined) {
        // Stable sort preserves the deterministic SQL tie-break order within each rank.
        matched.sort((a, b) => a.rank - b.rank);
      }

      const total = matched.length;
      const page = matched.slice(startOffset, startOffset + limit);
      const has_more = startOffset + page.length < total;
      const next_cursor = has_more ? encodeTaskListCursor(startOffset + page.length) : undefined;

      if (page.length === 0) {
        return {
          tasks: [],
          total,
          has_more: false,
          ...(tabCounts !== undefined ? { tab_counts: tabCounts } : {}),
        };
      }

      const ids = page.map((m) => m.entry.id);
      const placeholders = ids.map(() => "?").join(", ");
      const [depRows, commentRows] = await Promise.all([
        db.all<{ task_id: string; depends_on: string }>(
          `SELECT task_id, depends_on FROM task_deps WHERE task_id IN (${placeholders}) ORDER BY depends_on`,
          ids,
        ),
        db.all<{
          concept_id: string;
          seq: number | string;
          actor: string | null;
          at: string;
          payload: string | Record<string, unknown>;
          comment_count: number | string;
        }>(
          `SELECT concept_id, seq, actor, at, payload, comment_count
           FROM (
             SELECT
               concept_id,
               seq,
               actor,
               at,
               payload,
               COUNT(*) OVER (PARTITION BY concept_id) AS comment_count,
               ROW_NUMBER() OVER (PARTITION BY concept_id ORDER BY seq DESC) AS rn
             FROM events
             WHERE kind = 'task.commented' AND concept_id IN (${placeholders})
           ) ranked
           WHERE rn = 1`,
          ids,
        ),
      ]);
      const depsByTask = new Map<string, string[]>();
      for (const d of depRows) {
        if (visibility && !visibility.canReadId(d.depends_on)) continue;
        let list = depsByTask.get(d.task_id);
        if (!list) {
          list = [];
          depsByTask.set(d.task_id, list);
        }
        list.push(d.depends_on);
      }
      const commentByTask = new Map(commentRows.map((c) => [c.concept_id, c]));

      const tasks = page.map(({ entry, schedule }) => {
        const { row, live, effectiveState } = entry;
        const item: TaskListItem = {
          id: entry.id,
          body: entry.body,
          state: effectiveState,
          kind: row.kind,
          created_by: row.created_by,
          depends_on: depsByTask.get(entry.id) ?? [],
          priority: row.priority,
          sort_order: row.sort_order ?? null,
          tags: entry.tags,
          schedule,
          ready: row.ready === 1,
          updated_at: row.updated_at,
        };
        if (entry.title !== undefined) item.title = entry.title;
        if (row.assignee !== null) item.assignee = row.assignee;
        if (row.project_id !== null && (!visibility || visibility.canReadId(row.project_id))) {
          item.project = row.project_id;
        }
        if (row.parent_id !== null && (!visibility || visibility.canReadId(row.parent_id))) {
          item.parent = row.parent_id;
        }
        if (row.blocks !== null && (!visibility || visibility.canReadId(row.blocks))) {
          item.blocks = row.blocks;
        }
        if (entry.start_date !== undefined) item.start_date = entry.start_date;
        if (row.due_at !== null) item.due = row.due_at;
        if (entry.due_date !== undefined) item.due_date = entry.due_date;
        if (live && row.lease_owner !== null) item.lease_owner = row.lease_owner;
        if (live && row.lease_until !== null) item.lease_until = row.lease_until;
        if (entry.result !== undefined) item.result = entry.result;
        if (entry.proposed_closure !== undefined) item.proposed_closure = entry.proposed_closure;
        const childStates = childStatesByParent.get(entry.id);
        if (childStates) {
          const rollup = computeTaskRollup(childStates);
          if (rollup) item.children = rollup;
        }
        const commentRow = commentByTask.get(entry.id);
        if (commentRow !== undefined) {
          const count = Number(commentRow.comment_count);
          if (Number.isFinite(count) && count > 0) {
            item.comment_count = count;
          }
          const payload = parseEventPayload(commentRow.payload);
          const rawComment = payload.comment;
          if (typeof rawComment === "string") {
            const isReadOnlyTask =
              bodyRedactor !== undefined &&
              effectiveTaskAccess(acl, entry.row.concept_id, entry.row.project_id) === "read";
            const comment = isReadOnlyTask ? bodyRedactor.redactText(rawComment) : rawComment;
            item.latest_comment = {
              seq: Number(commentRow.seq),
              actor: commentRow.actor ?? "system",
              comment,
              at: commentRow.at,
            };
          }
        }
        return item;
      });

      return {
        tasks,
        total,
        has_more,
        ...(next_cursor !== undefined ? { next_cursor } : {}),
        ...(tabCounts !== undefined ? { tab_counts: tabCounts } : {}),
      };
    });
  }

  /**
   * Reads a single hydrated `TaskListItem` by concept id (or bare `t-xxxxxx`),
   * applying ACL read checks, redaction, derived schedule, children rollup,
   * dependencies, latest comment, and pending closure proposal.
   */
  async getTaskItem(rawId: string, options: { acl?: AclView | null } = {}): Promise<TaskListItem> {
    const id = normalizeTaskId(rawId);
    await expireExpiredLeases(this.#changes);
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    return this.#changes.readOnly(async (db, now) => {
      if (acl && !acl.canRead(id)) {
        throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
      }
      const row = await db.get<
        TaskRow & {
          title: string | null;
          body: string;
          tags: string;
          updated_at: string;
          snapshot: string | null;
        }
      >(
        `SELECT t.*, c.title, c.body, c.tags, c.updated_at, r.snapshot
         FROM tasks t
         JOIN concepts c ON c.id = t.concept_id
         LEFT JOIN concept_revisions r ON r.concept_id = t.concept_id AND r.version = c.version
         WHERE t.concept_id = ?`,
        [id],
      );
      if (!row || (acl && !canReadTask(acl, row.concept_id, row.project_id))) {
        throw new LoredeskError("NOT_FOUND", `Task ${id} does not exist`, { id });
      }

      const visibility = acl ? await loadCurrentAclVisibility(db, acl) : undefined;
      const [timeZone, bodyRedactor, depRows, commentRow, hierarchyRows] = await Promise.all([
        loadDeskTimezone(db),
        acl ? loadCurrentAclBodyRedactor(db, acl, visibility) : Promise.resolve(undefined),
        db.all<{ depends_on: string }>(
          "SELECT depends_on FROM task_deps WHERE task_id = ? ORDER BY depends_on",
          [id],
        ),
        db.get<{
          seq: number | string;
          actor: string | null;
          at: string;
          payload: string | Record<string, unknown>;
          comment_count: number | string;
        }>(
          `SELECT seq, actor, at, payload, comment_count
           FROM (
             SELECT
               seq,
               actor,
               at,
               payload,
               COUNT(*) OVER () AS comment_count,
               ROW_NUMBER() OVER (ORDER BY seq DESC) AS rn
             FROM events
             WHERE kind = 'task.commented' AND concept_id = ?
           ) ranked
           WHERE rn = 1`,
          [id],
        ),
        db.all<{
          concept_id: string;
          parent_id: string | null;
          project_id: string | null;
          state: TaskStateName;
          lease_until: string | null;
          start_date: string | null;
          due_at: string | null;
        }>(
          "SELECT concept_id, parent_id, project_id, state, lease_until, start_date, due_at FROM tasks WHERE parent_id IS NOT NULL",
        ),
      ]);

      const today = todayCalendarDate(now, timeZone);
      const live = leaseLive(row, now);
      const effectiveState: TaskStateName = row.state === "claimed" && !live ? "open" : row.state;
      const isReadOnlyTask =
        bodyRedactor !== undefined &&
        effectiveTaskAccess(acl, row.concept_id, row.project_id) === "read";
      const rawTags = JSON.parse(row.tags) as string[];
      const tags = isReadOnlyTask ? rawTags.map((tag) => bodyRedactor.redactText(tag)) : rawTags;
      const title =
        row.title !== null
          ? isReadOnlyTask
            ? bodyRedactor.redactText(row.title)
            : row.title
          : undefined;
      const body = isReadOnlyTask ? bodyRedactor.redactBody(row.body, row.concept_id) : row.body;
      const rawProposal = extractProposedClosureFromSnapshot(row.snapshot);
      const proposedClosure: ProposedClosure | undefined =
        rawProposal !== undefined && isReadOnlyTask
          ? {
              result: bodyRedactor.redactBody(rawProposal.result, row.concept_id),
              ...(rawProposal.comment !== undefined
                ? { comment: bodyRedactor.redactBody(rawProposal.comment, row.concept_id) }
                : {}),
              proposed_by: rawProposal.proposed_by,
              proposed_at: rawProposal.proposed_at,
            }
          : rawProposal;
      const startDate = row.start_date ?? undefined;
      const dueDate = row.due_at !== null ? extractCalendarDate(row.due_at) : undefined;

      const childrenByParent = new Map<
        string,
        Array<{ id: string; start_date?: string; due_date?: string }>
      >();
      const directChildStates: TaskStateName[] = [];
      for (const h of hierarchyRows) {
        if (h.parent_id === null) continue;
        if (acl && !canReadTask(acl, h.concept_id, h.project_id)) continue;
        const childLive = h.state === "claimed" && h.lease_until !== null && h.lease_until > now;
        const childState: TaskStateName = h.state === "claimed" && !childLive ? "open" : h.state;
        if (h.parent_id === id) {
          directChildStates.push(childState);
        }
        let kids = childrenByParent.get(h.parent_id);
        if (!kids) {
          kids = [];
          childrenByParent.set(h.parent_id, kids);
        }
        const childStart = h.start_date ?? undefined;
        const childDue = h.due_at !== null ? extractCalendarDate(h.due_at) : undefined;
        kids.push({
          id: h.concept_id,
          ...(childStart !== undefined ? { start_date: childStart } : {}),
          ...(childDue !== undefined ? { due_date: childDue } : {}),
        });
      }

      const descendantDates = collectDescendantScheduleDates(id, childrenByParent);
      const schedule = computeDerivedSchedule({
        ...(startDate !== undefined ? { start_date: startDate } : {}),
        ...(dueDate !== undefined ? { due_date: dueDate } : {}),
        state: effectiveState,
        today,
        descendantDates,
      });

      const dependsOn = depRows
        .map((d) => d.depends_on)
        .filter((depId) => !visibility || visibility.canReadId(depId));

      const item: TaskListItem = {
        id: row.concept_id,
        body,
        state: effectiveState,
        kind: row.kind,
        created_by: row.created_by,
        depends_on: dependsOn,
        priority: row.priority,
        sort_order: row.sort_order ?? null,
        tags,
        schedule,
        ready: row.ready === 1,
        updated_at: row.updated_at,
      };
      if (title !== undefined) item.title = title;
      if (row.assignee !== null) item.assignee = row.assignee;
      if (row.project_id !== null && (!visibility || visibility.canReadId(row.project_id))) {
        item.project = row.project_id;
      }
      if (row.parent_id !== null && (!visibility || visibility.canReadId(row.parent_id))) {
        item.parent = row.parent_id;
      }
      if (row.blocks !== null && (!visibility || visibility.canReadId(row.blocks))) {
        item.blocks = row.blocks;
      }
      if (startDate !== undefined) item.start_date = startDate;
      if (row.due_at !== null) item.due = row.due_at;
      if (dueDate !== undefined) item.due_date = dueDate;
      if (live && row.lease_owner !== null) item.lease_owner = row.lease_owner;
      if (live && row.lease_until !== null) item.lease_until = row.lease_until;
      if (row.result !== null) {
        item.result = isReadOnlyTask
          ? bodyRedactor.redactBody(row.result, row.concept_id)
          : row.result;
      }
      if (proposedClosure !== undefined) item.proposed_closure = proposedClosure;
      if (directChildStates.length > 0) {
        const rollup = computeTaskRollup(directChildStates);
        if (rollup) item.children = rollup;
      }
      if (commentRow !== undefined) {
        const count = Number(commentRow.comment_count);
        if (Number.isFinite(count) && count > 0) {
          item.comment_count = count;
        }
        const payload = parseEventPayload(commentRow.payload);
        const rawComment = payload.comment;
        if (typeof rawComment === "string") {
          const comment = isReadOnlyTask ? bodyRedactor.redactText(rawComment) : rawComment;
          item.latest_comment = {
            seq: Number(commentRow.seq),
            actor: commentRow.actor ?? "system",
            comment,
            at: commentRow.at,
          };
        }
      }
      return item;
    });
  }

  /** Builds a project planning roadmap strictly over ACL-visible tasks. */
  async projectRoadmap(
    input: ProjectRoadmapInput,
    options: { acl?: AclView | null } = {},
  ): Promise<ProjectRoadmapOutput> {
    validateTaskFilterDates(input);
    await expireExpiredLeases(this.#changes);
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    return this.#changes.readOnly(async (db, now) => {
      if (acl && !acl.canRead(input.project)) {
        throw new LoredeskError("NOT_FOUND", `Project ${input.project} does not exist`, {
          id: input.project,
        });
      }
      const projectRow = await db.get<{ concept_id: string; title: string | null }>(
        `SELECT p.concept_id, c.title
         FROM projects p
         JOIN concepts c ON c.id = p.concept_id
         WHERE p.concept_id = ?`,
        [input.project],
      );
      if (!projectRow) {
        throw new LoredeskError("NOT_FOUND", `Project ${input.project} does not exist`, {
          id: input.project,
        });
      }

      const visibility = acl ? await loadCurrentAclVisibility(db, acl) : undefined;
      const [timeZone, bodyRedactor, allRows] = await Promise.all([
        loadDeskTimezone(db),
        acl ? loadCurrentAclBodyRedactor(db, acl, visibility) : Promise.resolve(undefined),
        db.all<
          TaskRow & {
            title: string | null;
            tags: string;
            updated_at: string;
          }
        >(
          `SELECT t.*, c.title, c.tags, c.updated_at
           FROM tasks t
           JOIN concepts c ON c.id = t.concept_id
           ORDER BY t.sort_order IS NULL ASC, t.sort_order ASC, t.priority ASC, t.due_at IS NULL ASC, t.due_at ASC, c.updated_at DESC, t.concept_id ASC`,
        ),
      ]);
      const today = todayCalendarDate(now, timeZone);

      const isReadOnlyProject =
        bodyRedactor !== undefined && acl !== null && acl.accessFor(input.project) === "read";
      const projectTitle =
        projectRow.title !== null
          ? isReadOnlyProject
            ? bodyRedactor.redactText(projectRow.title)
            : projectRow.title
          : input.project;

      const visibleRows = allRows
        .filter((row) => !acl || canReadTask(acl, row.concept_id, row.project_id))
        .map((row) => {
          const live = leaseLive(row, now);
          const effectiveState: TaskStateName =
            row.state === "claimed" && !live ? "open" : row.state;
          return { row, live, effectiveState };
        });

      const activeBlockersByTarget = new Map<string, { assignee?: string }[]>();
      for (const { row, effectiveState } of visibleRows) {
        if (row.blocks !== null && !isFinished(effectiveState)) {
          let list = activeBlockersByTarget.get(row.blocks);
          if (!list) {
            list = [];
            activeBlockersByTarget.set(row.blocks, list);
          }
          list.push(row.assignee !== null ? { assignee: row.assignee } : {});
        }
      }

      const projectTasks: RoadmapTaskInput[] = [];
      for (const { row, live, effectiveState } of visibleRows) {
        if (row.project_id !== input.project) continue;
        const isReadOnlyTask =
          bodyRedactor !== undefined &&
          effectiveTaskAccess(acl, row.concept_id, row.project_id) === "read";
        const rawTags = JSON.parse(row.tags) as string[];
        const tags = isReadOnlyTask ? rawTags.map((tag) => bodyRedactor.redactText(tag)) : rawTags;
        const title =
          row.title !== null
            ? isReadOnlyTask
              ? bodyRedactor.redactText(row.title)
              : row.title
            : undefined;
        const startDate = row.start_date ?? undefined;
        const dueDate = row.due_at !== null ? extractCalendarDate(row.due_at) : undefined;
        const blockedOnHuman = isTaskBlockedOnHuman(
          {
            state: effectiveState,
            ...(row.assignee !== null ? { assignee: row.assignee } : {}),
          },
          activeBlockersByTarget.get(row.concept_id),
        );
        const node: RoadmapTaskInput = {
          id: row.concept_id,
          kind: row.kind,
          state: effectiveState,
          ready: row.ready === 1,
          priority: row.priority,
          sort_order: row.sort_order ?? null,
          tags,
          blocked_on_human: blockedOnHuman,
        };
        if (title !== undefined) node.title = title;
        if (row.assignee !== null) node.assignee = row.assignee;
        if (live && row.lease_owner !== null) node.lease_owner = row.lease_owner;
        if (live && row.lease_until !== null) node.lease_until = row.lease_until;
        if (row.parent_id !== null && (!visibility || visibility.canReadId(row.parent_id))) {
          node.parent = row.parent_id;
        }
        if (startDate !== undefined) node.start_date = startDate;
        if (dueDate !== undefined) node.due_date = dueDate;
        projectTasks.push(node);
      }

      return buildProjectRoadmap({
        projectId: input.project,
        projectTitle,
        today,
        tasks: projectTasks,
        filters: input,
      });
    });
  }

  async #nextInQueue(
    scope: ChangeScope,
    actor: string,
    input: TaskClaimInput,
    acl: AclView | null,
  ): Promise<string | undefined> {
    if (acl !== null && input.project !== undefined && !acl.canWrite(input.project)) {
      return undefined;
    }
    const params: SqlValue[] = [scope.now, actor];
    let filters = "";
    if (input.project !== undefined) {
      filters += " AND t.project_id = ?";
      params.push(input.project);
    }
    if (input.kind !== undefined) {
      filters += " AND t.kind = ?";
      params.push(input.kind);
    }
    // ASSUMPTION: queue order is priority, then due date (none last), then tasks
    // assigned to me before unassigned ones, then explicit sort_order (none last), then oldest first.
    if (acl === null) {
      const row = await scope.tx.get<{ concept_id: string }>(
        `SELECT t.concept_id FROM tasks t JOIN concepts c ON c.id = t.concept_id
         WHERE (t.state = 'open' OR (t.state = 'claimed' AND (t.lease_until IS NULL OR t.lease_until <= ?)))
           AND t.ready = 1 AND (t.assignee = ? OR t.assignee IS NULL)${filters}
         ORDER BY t.priority, t.due_at IS NULL, t.due_at, t.assignee IS NULL, t.sort_order IS NULL, t.sort_order, c.created_at, c.id
         LIMIT 1`,
        params,
      );
      return row?.concept_id;
    }
    const rows = await scope.tx.all<{ concept_id: string; project_id: string | null }>(
      `SELECT t.concept_id, t.project_id FROM tasks t JOIN concepts c ON c.id = t.concept_id
       WHERE (t.state = 'open' OR (t.state = 'claimed' AND (t.lease_until IS NULL OR t.lease_until <= ?)))
         AND t.ready = 1 AND (t.assignee = ? OR t.assignee IS NULL)${filters}
       ORDER BY t.priority, t.due_at IS NULL, t.due_at, t.assignee IS NULL, t.sort_order IS NULL, t.sort_order, c.created_at, c.id`,
      params,
    );
    for (const row of rows) {
      if (canWriteTask(acl, row.concept_id, row.project_id)) {
        return row.concept_id;
      }
    }
    return undefined;
  }

  async #spawnNextRecurrence(
    scope: ChangeScope,
    previousId: string,
    previousConcept: ConceptState,
    completedTask: TaskState,
  ): Promise<void> {
    if (completedTask.recur === undefined) return;
    const timeZone = await loadDeskTimezone(scope.tx);
    const rule = tryParseRrule(completedTask.recur, timeZone);
    if (!rule) return;
    const dueMs =
      completedTask.due !== undefined ? parseTaskTime(completedTask.due, timeZone) : undefined;
    const remindMs =
      completedTask.remind_at !== undefined
        ? parseTaskTime(completedTask.remind_at, timeZone)
        : undefined;
    const anchorMs = dueMs ?? remindMs;
    if (anchorMs === undefined) return;
    const anchorRaw =
      dueMs !== undefined ? (completedTask.due ?? "") : (completedTask.remind_at ?? "");
    const nowMs = Date.parse(scope.now);
    const afterMs = Number.isFinite(nowMs) ? nowMs : undefined;
    const useLocalCalendar = timeZone !== undefined && !hasExplicitTimeZone(anchorRaw);

    let nextAnchorMs: number;
    let nextAnchorFloatingMs: number | undefined;
    let nextRule: string;

    if (useLocalCalendar) {
      const anchorFloatingMs =
        parseZonelessWallMs(anchorRaw) ?? utcMsToFloatingMs(anchorMs, timeZone);
      const localOcc = nextLocalOccurrence(rule, anchorFloatingMs, afterMs, timeZone);
      if (!localOcc) return;
      nextAnchorMs = localOcc.at;
      nextAnchorFloatingMs = localOcc.floatingAt;
      nextRule = localOcc.nextRule;
    } else {
      const occ = nextOccurrence(rule, anchorMs, afterMs);
      if (!occ) return;
      nextAnchorMs = occ.at;
      nextRule = occ.nextRule;
    }

    const deltaMs = nextAnchorMs - anchorMs;
    if (!Number.isFinite(deltaMs)) return;

    let nextDue: string | undefined;
    let nextDueMs: number | undefined;
    let dueFloatingMs: number | undefined;
    let nextDueFloatingMs: number | undefined;
    if (completedTask.due !== undefined) {
      if (dueMs !== undefined) {
        if (useLocalCalendar && nextAnchorFloatingMs !== undefined && timeZone !== undefined) {
          dueFloatingMs =
            parseZonelessWallMs(completedTask.due) ?? utcMsToFloatingMs(dueMs, timeZone);
          nextDueFloatingMs = nextAnchorFloatingMs;
          // Keep local occurrences zoneless so the next completion still uses the local calendar.
          const formatted = isDateOnlyTaskTime(completedTask.due)
            ? formatTaskTime(nextDueFloatingMs, "date")
            : formatZonelessWallTime(nextDueFloatingMs);
          if (formatted === undefined) return;
          nextDue = formatted;
          nextDueMs = parseTaskTime(nextDue, timeZone);
          if (nextDueMs === undefined) return;
        } else {
          const formatted = formatTaskTime(
            nextAnchorMs,
            isDateOnlyTaskTime(completedTask.due) ? "date" : "timestamp",
          );
          if (formatted === undefined) return;
          nextDue = formatted;
          nextDueMs = parseTaskTime(nextDue, timeZone);
          if (nextDueMs === undefined) return;
        }
      } else {
        nextDue = completedTask.due;
      }
    }

    let nextRemindAt: string | undefined;
    let nextRemindMs: number | undefined;
    if (completedTask.remind_at !== undefined && remindMs !== undefined) {
      const remindIsDateOnly = isDateOnlyTaskTime(completedTask.remind_at);
      const remindIsLocal = timeZone !== undefined && !hasExplicitTimeZone(completedTask.remind_at);

      if (
        dueMs !== undefined &&
        nextDueMs !== undefined &&
        dueFloatingMs !== undefined &&
        nextDueFloatingMs !== undefined &&
        remindIsLocal &&
        timeZone !== undefined
      ) {
        // Compute relative offset in local wall-clock space so wall times stay invariant across DST.
        const remindFloatingMs =
          parseZonelessWallMs(completedTask.remind_at) ?? utcMsToFloatingMs(remindMs, timeZone);
        const targetRemindFloatingMs = nextDueFloatingMs + (remindFloatingMs - dueFloatingMs);
        const targetRemindUtcMs = floatingMsToUtcMs(targetRemindFloatingMs, timeZone);
        if (!isValidTaskTimeMs(targetRemindUtcMs)) return;
        const formatted = remindIsDateOnly
          ? formatTaskTime(targetRemindFloatingMs, "date")
          : formatZonelessWallTime(targetRemindFloatingMs);
        if (formatted === undefined) return;
        nextRemindAt = formatted;
        nextRemindMs = parseTaskTime(nextRemindAt, timeZone);
        if (nextRemindMs === undefined) return;
      } else if (
        dueMs === undefined &&
        useLocalCalendar &&
        nextAnchorFloatingMs !== undefined &&
        timeZone !== undefined
      ) {
        const formatted = remindIsDateOnly
          ? formatTaskTime(nextAnchorFloatingMs, "date")
          : formatZonelessWallTime(nextAnchorFloatingMs);
        if (formatted === undefined) return;
        nextRemindAt = formatted;
        nextRemindMs = parseTaskTime(nextRemindAt, timeZone);
        if (nextRemindMs === undefined) return;
      } else {
        const targetRemindMs =
          dueMs !== undefined && nextDueMs !== undefined
            ? nextDueMs + (remindMs - dueMs)
            : remindMs + deltaMs;
        if (!isValidTaskTimeMs(targetRemindMs)) return;
        const formatted =
          remindIsDateOnly && timeZone !== undefined
            ? formatTaskTime(utcMsToFloatingMs(targetRemindMs, timeZone), "date")
            : formatTaskTime(targetRemindMs, remindIsDateOnly ? "date" : "timestamp");
        if (formatted === undefined) return;
        nextRemindAt = formatted;
        nextRemindMs = parseTaskTime(nextRemindAt, timeZone);
        if (nextRemindMs === undefined) return;
      }
    }

    const nextId = await this.#newTaskId(scope);
    const nextTask: TaskState = {
      kind: completedTask.kind,
      state: "open",
      created_by: completedTask.created_by,
      depends_on: [...completedTask.depends_on],
      priority: completedTask.priority,
      refs: mergeRefs([], completedTask.refs),
      recur: nextRule,
    };
    if (completedTask.assignee !== undefined) nextTask.assignee = completedTask.assignee;
    if (completedTask.project !== undefined) nextTask.project = completedTask.project;
    if (completedTask.sort_order !== undefined) nextTask.sort_order = completedTask.sort_order;
    const nextDueDate = nextDue !== undefined ? extractCalendarDate(nextDue) : undefined;
    if (nextDue !== undefined) nextTask.due = nextDue;
    if (nextDueDate !== undefined) nextTask.due_date = nextDueDate;
    if (completedTask.start_date !== undefined) {
      const prevDueDate = completedTask.due_date ?? extractCalendarDate(completedTask.due);
      if (prevDueDate !== undefined && nextDueDate !== undefined) {
        const dayDeltaMs = diffCalendarDays(prevDueDate, nextDueDate) * 86_400_000;
        const shiftedStart = shiftTaskTime(completedTask.start_date, dayDeltaMs);
        if (shiftedStart !== undefined) nextTask.start_date = shiftedStart;
      } else if (nextDueDate === undefined || completedTask.start_date <= nextDueDate) {
        nextTask.start_date = completedTask.start_date;
      }
    }
    if (nextRemindAt !== undefined) nextTask.remind_at = nextRemindAt;

    const nextState: ConceptState = {
      type: "Task",
      tags: [...previousConcept.tags],
      extra: structuredClone(previousConcept.extra),
      status: "published",
      body: previousConcept.body,
      task: nextTask,
    };
    if (previousConcept.title !== undefined) nextState.title = previousConcept.title;

    await scope.put(nextId, nextState);
    // When a shifted reminder is already in the past at completion time while the new due date
    // is still in the future, treat task.remind as already sent so it does not fire immediately.
    if (
      Number.isFinite(nowMs) &&
      nextRemindAt !== undefined &&
      nextRemindMs !== undefined &&
      nextDueMs !== undefined &&
      nextRemindMs <= nowMs &&
      nextDueMs > nowMs
    ) {
      await upsertTaskTimeMarker(scope.tx, taskRemindMarkerKey(nextId), nextRemindAt, scope.now);
    }
    const payload: Record<string, unknown> = {
      title: previousConcept.title ?? null,
      previous: previousId,
    };
    if (nextTask.due !== undefined) payload.due = nextTask.due;
    if (nextTask.remind_at !== undefined) payload.remind_at = nextTask.remind_at;
    if (nextTask.assignee !== undefined) payload.assignee = nextTask.assignee;
    await scope.event("task.recurred", nextId, payload);
  }

  async #newTaskId(scope: ChangeScope): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = generateTaskId(this.#random);
      const taken = await scope.tx.get(
        "SELECT 1 AS x FROM concept_revisions WHERE concept_id = ? LIMIT 1",
        [id],
      );
      if (!taken) return id;
    }
    throw new Error("Could not generate a free task id");
  }
}
