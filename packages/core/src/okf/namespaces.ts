import { DEFAULT_LINK_WEIGHT } from "../concepts/change-service.js";
import { type ConceptStatus, isConceptStatus } from "../frontmatter.js";
import { isValidConceptId, parseActorId } from "../ids.js";
import { resolveLinkTarget } from "../links.js";
import { validateKinds } from "../tasks/project-service.js";
import { parseRrule } from "../tasks/rrule.js";
import { extractCalendarDate, isIsoCalendarDate } from "../tasks/schedule.js";
import {
  DEFAULT_KINDS,
  isValidSortOrder,
  PROJECT_STATES,
  type ProjectState,
  type ProjectStateName,
  type ProposedClosure,
  TASK_STATES,
  type TaskRef,
  type TaskState,
  type TaskStateName,
} from "../tasks/types.js";
import type { ImportWarning } from "./types.js";

function warn(warnings: ImportWarning[], path: string, message: string): void {
  warnings.push({ code: "INVALID_NAMESPACE", path, message });
}

function isValidActor(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    parseActorId(value);
    return true;
  } catch {
    return false;
  }
}

export interface ParsedLoredeskLink {
  to: string;
  /**
   * True when `to` was resolved from a Markdown link path (e.g. `../company/pricing.md`)
   * against the final concept id rather than written as a bare concept id.
   */
  resolvedFromPath?: boolean;
  /** Defined when omitted (default 0.5) or valid/clamped; undefined when present-but-invalid (keep existing/default). */
  weight?: number;
  /** Defined when omitted/null (null) or valid non-empty string; undefined when present-but-invalid (keep existing/default). */
  kind?: string | null;
}

export interface ParsedLoredeskMetadata {
  salience?: number;
  links?: ParsedLoredeskLink[];
}

/** Extracts `status` from `loredesk:` namespace; falls back to defaultStatus on invalid values. */
export function parseLoredeskStatus(
  raw: Record<string, unknown> | undefined,
  defaultStatus: ConceptStatus,
  path: string,
  warnings: ImportWarning[],
): ConceptStatus {
  if (!raw || raw.status === undefined) return defaultStatus;
  if (isConceptStatus(raw.status)) return raw.status;
  warn(warnings, path, `Invalid loredesk.status '${String(raw.status)}', using '${defaultStatus}'`);
  return defaultStatus;
}

/**
 * Parses `salience` and `links` from the `loredesk:` namespace. Never throws;
 * invalid or out-of-range values produce `INVALID_NAMESPACE` warnings and are
 * ignored or clamped.
 */
export function parseLoredeskMetadata(
  raw: Record<string, unknown> | undefined,
  fromId: string,
  path: string,
  warnings: ImportWarning[],
): ParsedLoredeskMetadata {
  const out: ParsedLoredeskMetadata = {};
  if (!raw) return out;

  if (raw.salience !== undefined) {
    if (typeof raw.salience !== "number" || !Number.isFinite(raw.salience)) {
      warn(warnings, path, `Invalid loredesk.salience '${String(raw.salience)}', ignored`);
    } else if (raw.salience < 0 || raw.salience > 1) {
      const clamped = Math.min(1, Math.max(0, raw.salience));
      warn(
        warnings,
        path,
        `loredesk.salience ${raw.salience} out of [0, 1], clamped to ${clamped}`,
      );
      out.salience = clamped;
    } else {
      out.salience = raw.salience === 0 ? 0 : raw.salience;
    }
  }

  if (raw.links !== undefined) {
    if (!Array.isArray(raw.links)) {
      warn(warnings, path, "loredesk.links must be a list, ignored");
    } else {
      const byTarget = new Map<string, ParsedLoredeskLink>();
      for (const item of raw.links) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          warn(warnings, path, "Invalid entry in loredesk.links (expected mapping), ignored");
          continue;
        }
        const rec = item as Record<string, unknown>;
        if (typeof rec.to !== "string" || rec.to.trim() === "") {
          warn(warnings, path, "loredesk.links entry missing string 'to', ignored");
          continue;
        }
        const rawTo = rec.to.trim();
        const isConceptId = isValidConceptId(rawTo);
        const resolvedTo = isConceptId ? rawTo : resolveLinkTarget(rawTo, fromId);
        if (resolvedTo === undefined) {
          warn(warnings, path, `Invalid loredesk.links target '${rawTo}', ignored`);
          continue;
        }

        let weight: number | undefined;
        if (rec.weight === undefined) {
          weight = DEFAULT_LINK_WEIGHT;
        } else if (typeof rec.weight === "number" && Number.isFinite(rec.weight)) {
          if (rec.weight < 0 || rec.weight > 1) {
            weight = Math.min(1, Math.max(0, rec.weight));
            warn(
              warnings,
              path,
              `loredesk.links['${resolvedTo}'].weight ${rec.weight} out of [0, 1], clamped to ${weight}`,
            );
          } else {
            weight = rec.weight === 0 ? 0 : rec.weight;
          }
        } else {
          warn(
            warnings,
            path,
            `Invalid loredesk.links['${resolvedTo}'].weight '${String(rec.weight)}', ignored`,
          );
        }

        let kind: string | null | undefined;
        if (rec.kind === undefined || rec.kind === null) {
          kind = null;
        } else if (typeof rec.kind === "string" && rec.kind.trim() !== "") {
          kind = rec.kind;
        } else {
          warn(
            warnings,
            path,
            `Invalid loredesk.links['${resolvedTo}'].kind '${String(rec.kind)}', ignored`,
          );
        }

        if (byTarget.has(resolvedTo)) {
          warn(
            warnings,
            path,
            `Duplicate loredesk.links entry for '${resolvedTo}', using last entry`,
          );
          byTarget.delete(resolvedTo);
        }
        const parsedLink: ParsedLoredeskLink = { to: resolvedTo };
        if (!isConceptId) parsedLink.resolvedFromPath = true;
        if (weight !== undefined) parsedLink.weight = weight;
        if (kind !== undefined) parsedLink.kind = kind;
        byTarget.set(resolvedTo, parsedLink);
      }

      if (byTarget.size > 0) {
        out.links = [...byTarget.values()];
      }
    }
  }

  return out;
}

/** Parses `project:` frontmatter into ProjectState. Never throws; invalid fields become warnings. */
export function parseProjectNamespace(
  raw: Record<string, unknown>,
  path: string,
  warnings: ImportWarning[],
): ProjectState {
  let state: ProjectStateName = "active";
  if (raw.state !== undefined) {
    if (
      typeof raw.state === "string" &&
      (PROJECT_STATES as readonly string[]).includes(raw.state)
    ) {
      state = raw.state as ProjectStateName;
    } else {
      warn(warnings, path, `Invalid project.state '${String(raw.state)}', using 'active'`);
    }
  }

  let kinds = [...DEFAULT_KINDS];
  if (raw.kinds !== undefined) {
    if (Array.isArray(raw.kinds) && raw.kinds.every((k) => typeof k === "string")) {
      try {
        validateKinds(raw.kinds);
        kinds = [...raw.kinds];
      } catch (error) {
        warn(warnings, path, `Invalid project.kinds (${(error as Error).message}), using default`);
      }
    } else {
      warn(warnings, path, "project.kinds must be a list of strings, using default");
    }
  }

  const project: ProjectState = { state, kinds };
  if (raw.owner !== undefined) {
    if (isValidActor(raw.owner)) project.owner = raw.owner;
    else warn(warnings, path, `Invalid project.owner '${String(raw.owner)}', ignored`);
  }
  return project;
}

function parseRefs(raw: unknown, path: string, warnings: ImportWarning[]): TaskRef[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    warn(warnings, path, "task.refs must be a list, ignored");
    return [];
  }
  const refs: TaskRef[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      warn(warnings, path, "Invalid entry in task.refs, ignored");
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.type !== "string" || rec.type.trim() === "") {
      warn(warnings, path, "task.refs entry missing string 'type', ignored");
      continue;
    }
    const ref: TaskRef = { type: rec.type };
    if (typeof rec.url === "string") ref.url = rec.url;
    if (typeof rec.name === "string") ref.name = rec.name;
    refs.push(ref);
  }
  return refs;
}

/** Parses `task:` frontmatter into TaskState. Never throws; invalid fields become warnings. */
export function parseTaskNamespace(
  raw: Record<string, unknown>,
  fallbackActor: string,
  path: string,
  warnings: ImportWarning[],
): TaskState {
  let state: TaskStateName = "open";
  if (raw.state !== undefined) {
    if (typeof raw.state === "string" && (TASK_STATES as readonly string[]).includes(raw.state)) {
      state = raw.state as TaskStateName;
    } else {
      warn(warnings, path, `Invalid task.state '${String(raw.state)}', using 'open'`);
    }
  }

  let kind = "task";
  if (raw.kind !== undefined) {
    if (typeof raw.kind === "string" && raw.kind.trim() !== "") kind = raw.kind;
    else warn(warnings, path, "Invalid task.kind, using 'task'");
  }

  let createdBy = fallbackActor;
  if (raw.created_by !== undefined) {
    if (isValidActor(raw.created_by)) createdBy = raw.created_by;
    else warn(warnings, path, `Invalid task.created_by '${String(raw.created_by)}', using actor`);
  }

  let priority = 2;
  if (raw.priority !== undefined) {
    if (
      typeof raw.priority === "number" &&
      Number.isInteger(raw.priority) &&
      raw.priority >= 0 &&
      raw.priority <= 3
    ) {
      priority = raw.priority;
    } else {
      warn(warnings, path, `Invalid task.priority '${String(raw.priority)}', using 2`);
    }
  }

  const dependsOn: string[] = [];
  if (raw.depends_on !== undefined) {
    if (Array.isArray(raw.depends_on)) {
      for (const dep of raw.depends_on) {
        if (typeof dep === "string" && isValidConceptId(dep)) dependsOn.push(dep);
        else warn(warnings, path, `Invalid task.depends_on entry '${String(dep)}', ignored`);
      }
    } else {
      warn(warnings, path, "task.depends_on must be a list of concept ids, ignored");
    }
  }

  const task: TaskState = {
    kind,
    state,
    created_by: createdBy,
    depends_on: [...new Set(dependsOn)].sort(),
    priority,
    refs: parseRefs(raw.refs, path, warnings),
  };

  if (raw.assignee !== undefined) {
    if (isValidActor(raw.assignee)) task.assignee = raw.assignee;
    else warn(warnings, path, `Invalid task.assignee '${String(raw.assignee)}', ignored`);
  }
  if (raw.sort_order !== undefined) {
    if (isValidSortOrder(raw.sort_order)) {
      task.sort_order = raw.sort_order;
    } else {
      warn(warnings, path, `Invalid task.sort_order '${String(raw.sort_order)}', ignored`);
    }
  }
  for (const key of ["project", "parent", "blocks"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value === "string" && isValidConceptId(value)) task[key] = value;
    else warn(warnings, path, `Invalid task.${key} '${String(value)}', ignored`);
  }
  for (const key of ["start_date", "due", "due_date", "remind_at", "recur", "result"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value === "string") task[key] = value;
    else warn(warnings, path, `Invalid task.${key}, expected string, ignored`);
  }
  if (task.start_date !== undefined && !isIsoCalendarDate(task.start_date)) {
    warn(
      warnings,
      path,
      `Invalid task.start_date '${task.start_date}' (expected YYYY-MM-DD), stored verbatim`,
    );
  }
  if (task.due_date !== undefined) {
    if (!isIsoCalendarDate(task.due_date)) {
      warn(
        warnings,
        path,
        `Invalid task.due_date '${task.due_date}' (expected YYYY-MM-DD), stored verbatim`,
      );
    }
    if (task.due === undefined) {
      task.due = task.due_date;
    }
  } else if (task.due !== undefined) {
    const derivedDueDate = extractCalendarDate(task.due);
    if (derivedDueDate !== undefined) {
      task.due_date = derivedDueDate;
    }
  }
  if (task.recur !== undefined) {
    try {
      parseRrule(task.recur);
    } catch (error) {
      // Keep OKF import lenient: store the rule verbatim and report a warning.
      warn(warnings, path, `Invalid task.recur (${(error as Error).message}), stored verbatim`);
    }
  }
  if (raw.proposed_closure !== undefined) {
    if (
      typeof raw.proposed_closure === "object" &&
      raw.proposed_closure !== null &&
      !Array.isArray(raw.proposed_closure)
    ) {
      const rec = raw.proposed_closure as Record<string, unknown>;
      if (
        isValidActor(rec.proposed_by) &&
        typeof rec.proposed_at === "string" &&
        rec.proposed_at.trim() !== "" &&
        typeof rec.result === "string" &&
        rec.result.trim() !== ""
      ) {
        const proposal: ProposedClosure = {
          result: rec.result,
          proposed_by: rec.proposed_by,
          proposed_at: rec.proposed_at,
        };
        if (typeof rec.comment === "string" && rec.comment.trim() !== "") {
          proposal.comment = rec.comment;
        }
        task.proposed_closure = proposal;
      } else {
        warn(warnings, path, "Invalid task.proposed_closure fields, ignored");
      }
    } else {
      warn(warnings, path, "task.proposed_closure must be an object, ignored");
    }
  }
  return task;
}
