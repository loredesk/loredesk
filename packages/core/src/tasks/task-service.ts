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
import { computeTaskRollup, leaseLive, loadTaskRow, type TaskRow } from "../concepts/structured.js";
import type { Concept, ConceptState } from "../concepts/types.js";
import type { ListTasksQuery, TaskListItem } from "../contracts/rest.js";
import { assertNoDueInTaskUpdate } from "../contracts/tools.js";
import { LoredeskError } from "../errors.js";
import { cryptoRandomBytes, generateTaskId, parseActorId, type RandomBytes } from "../ids.js";
import { loadTaskScratch } from "../scratch/scratch-service.js";
import type { SqlValue, Storage } from "../storage/types.js";
import {
  expireExpiredLeases,
  type LoadedTask,
  loadTask,
  maybeAutoComplete,
  onTaskFinished,
  putTask,
} from "./lifecycle.js";
import { taskRemindMarkerKey, upsertTaskTimeMarker } from "./reminder-markers.js";
import { nextLocalOccurrence, nextOccurrence, parseRrule, tryParseRrule } from "./rrule.js";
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
} from "./time.js";
import { floatingMsToUtcMs, loadDeskTimezone, utcMsToFloatingMs } from "./timezone.js";
import {
  canonicalTask,
  DEFAULT_KINDS,
  type TaskClaimInput,
  type TaskCreateInput,
  type TaskCreateResult,
  type TaskFields,
  type TaskRef,
  type TaskState,
  type TaskStateName,
  type TaskUpdateInput,
  type TaskUpdateResult,
} from "./types.js";

export const DEFAULT_LEASE_SECONDS = 900;
export const MAX_LEASE_SECONDS = 7200;
/** task_claim returns at most this many linked concepts as context. */
export const MAX_CLAIM_CONTEXT = 10;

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
      const dueMs = input.due !== undefined ? parseTaskTime(input.due) : undefined;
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
      const id = await this.#newTaskId(scope);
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
        if (isFinished(parent.effective)) {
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
      if (input.due !== undefined) task.due = input.due;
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

      const result: TaskCreateResult = { id, state: "open", ready: true };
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
    if (input.reassign !== undefined) parseActorId(input.reassign);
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
      const id = input.id;
      const title = loaded.current.row.title;
      const next: TaskState = { ...loaded.task, state: effective };
      const events: [string, Record<string, unknown>][] = [];
      const result: TaskUpdateResult = { id, state: effective };

      if (input.result !== undefined && input.state !== "done") {
        throw new LoredeskError("INVALID_TRANSITION", "result is only accepted with state: done", {
          id,
        });
      }
      if (input.state !== undefined) {
        const action: TaskAction =
          input.state === "open" ? "release" : input.state === "done" ? "done" : "cancel";
        if (
          (action === "done" || action === "cancel") &&
          loaded.task.assignee !== undefined &&
          loaded.task.assignee !== actor
        ) {
          throw new LoredeskError(
            "NOT_ASSIGNED_TO_YOU",
            `${id} is assigned to ${loaded.task.assignee}`,
            {
              id,
              assignee: loaded.task.assignee,
            },
          );
        }
        if (holder !== undefined && holder !== actor) {
          throw new LoredeskError("LEASE_HELD", `${id} is claimed by ${holder}`, {
            id,
            lease_owner: holder,
          });
        }
        next.state = transition(effective, action);
        if (action === "done") {
          // ASSUMPTION: a missing result is reported as INVALID_TRANSITION (no dedicated code).
          if (input.result === undefined || input.result.trim() === "") {
            throw new LoredeskError("INVALID_TRANSITION", "result is required when state = done", {
              id,
            });
          }
          next.result = input.result;
          events.push(["task.done", { title, result: input.result }]);
        } else if (action === "cancel") {
          events.push(["task.cancelled", { title }]);
        } else {
          events.push(["task.released", { title }]);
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
        if (holder !== undefined && holder !== actor) {
          throw new LoredeskError("LEASE_HELD", `${id} is claimed by ${holder}`, {
            id,
            lease_owner: holder,
          });
        }
        if (next.state === "claimed" && holder === actor && input.reassign !== actor) {
          // Handing off a claimed task releases the live lease so assignee and lease_owner stay consistent.
          next.state = transition(next.state, "release");
          events.push(["task.released", { title }]);
        }
        if (input.reassign !== loaded.task.assignee) {
          next.assignee = input.reassign;
          events.push([
            "task.assigned",
            { title, assignee: input.reassign, previous: loaded.task.assignee ?? null },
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
          if (isFinished(newParent.effective)) {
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
        if (holder !== undefined && holder !== actor) {
          throw new LoredeskError("LEASE_HELD", `${id} is claimed by ${holder}`, {
            id,
            lease_owner: holder,
          });
        }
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
        if (next.recur !== undefined) {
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

      if (!sameTask(loaded.task, next)) {
        await putTask(scope, loaded.current, next, next.state === "claimed" ? undefined : null);
      }
      if (extendedUntil !== undefined && next.state === "claimed") {
        await scope.setLease(id, { owner: actor, until: extendedUntil });
      }
      for (const [kind, payload] of events) await scope.event(kind, id, payload);
      if (input.comment !== undefined) {
        // ASSUMPTION: comments are events (task.commented), not part of the versioned body.
        await scope.event("task.commented", id, { title, comment: input.comment });
      }

      result.state = next.state;
      const newlyFinished = isFinished(next.state) && !isFinished(effective);
      if (newlyFinished) {
        const unblocked = await onTaskFinished(scope, id, next);
        if (unblocked !== undefined && (await isTaskReadable(scope, unblocked, readAcl))) {
          result.unblocked_parent = unblocked;
        }
        if (next.state === "done" && next.recur !== undefined) {
          await this.#spawnNextRecurrence(scope, id, loaded.current.state, next);
        }
      } else if (parentChanged && isFinished(next.state) && next.parent !== undefined) {
        await maybeAutoComplete(scope, next.parent);
      }
      if (oldParent !== undefined) {
        await maybeAutoComplete(scope, oldParent);
      }
      return result;
    });
  }

  /** Lists tasks with optional filters, finalising any expired leases first. */
  async listTasks(
    query: ListTasksQuery = {},
    options: { acl?: AclView | null } = {},
  ): Promise<TaskListItem[]> {
    await expireExpiredLeases(this.#changes);
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    return this.#changes.readOnly(async (db, now) => {
      const visibility = acl ? await loadCurrentAclVisibility(db, acl) : undefined;
      if (
        visibility &&
        ((query.project !== undefined && !visibility.canReadId(query.project)) ||
          (query.parent !== undefined && !visibility.canReadId(query.parent)) ||
          (query.blocks !== undefined && !visibility.canReadId(query.blocks)))
      ) {
        return [];
      }

      const clauses: string[] = [];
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
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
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
        .filter((row) => !acl || canReadTask(acl, row.concept_id, row.project_id))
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
        `SELECT task_id, depends_on FROM task_deps WHERE task_id IN (${placeholders}) ORDER BY depends_on`,
        ids,
      );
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

      const childRows = await db.all<{
        concept_id: string;
        project_id: string | null;
        parent_id: string;
        state: TaskStateName;
        lease_until: string | null;
      }>(
        `SELECT concept_id, project_id, parent_id, state, lease_until FROM tasks WHERE parent_id IN (${placeholders})`,
        ids,
      );
      const childStatesByParent = new Map<string, TaskStateName[]>();
      for (const c of childRows) {
        if (acl && !canReadTask(acl, c.concept_id, c.project_id)) continue;
        let list = childStatesByParent.get(c.parent_id);
        if (!list) {
          list = [];
          childStatesByParent.set(c.parent_id, list);
        }
        list.push(c.state === "claimed" && !leaseLive(c, now) ? "open" : c.state);
      }

      const bodyRedactor = acl ? await loadCurrentAclBodyRedactor(db, acl, visibility) : undefined;

      return effectiveRows.map(({ row, live, effectiveState }) => {
        const dependsOn = depsByTask.get(row.concept_id) ?? [];
        const ready = row.ready === 1;
        const isReadOnlyTask =
          bodyRedactor !== undefined &&
          effectiveTaskAccess(acl, row.concept_id, row.project_id) === "read";
        const body = isReadOnlyTask ? bodyRedactor.redactBody(row.body, row.concept_id) : row.body;
        const item: TaskListItem = {
          id: row.concept_id,
          body,
          state: effectiveState,
          kind: row.kind,
          created_by: row.created_by,
          depends_on: dependsOn,
          priority: row.priority,
          ready,
          updated_at: row.updated_at,
        };
        if (row.title !== null) {
          item.title = isReadOnlyTask ? bodyRedactor.redactText(row.title) : row.title;
        }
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
    // assigned to me before unassigned ones, then oldest first.
    if (acl === null) {
      const row = await scope.tx.get<{ concept_id: string }>(
        `SELECT t.concept_id FROM tasks t JOIN concepts c ON c.id = t.concept_id
         WHERE (t.state = 'open' OR (t.state = 'claimed' AND (t.lease_until IS NULL OR t.lease_until <= ?)))
           AND t.ready = 1 AND (t.assignee = ? OR t.assignee IS NULL)${filters}
         ORDER BY t.priority, t.due_at IS NULL, t.due_at, t.assignee IS NULL, c.created_at, c.id
         LIMIT 1`,
        params,
      );
      return row?.concept_id;
    }
    const rows = await scope.tx.all<{ concept_id: string; project_id: string | null }>(
      `SELECT t.concept_id, t.project_id FROM tasks t JOIN concepts c ON c.id = t.concept_id
       WHERE (t.state = 'open' OR (t.state = 'claimed' AND (t.lease_until IS NULL OR t.lease_until <= ?)))
         AND t.ready = 1 AND (t.assignee = ? OR t.assignee IS NULL)${filters}
       ORDER BY t.priority, t.due_at IS NULL, t.due_at, t.assignee IS NULL, c.created_at, c.id`,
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
    if (nextDue !== undefined) nextTask.due = nextDue;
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
