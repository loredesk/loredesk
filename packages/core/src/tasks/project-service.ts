import {
  type AclView,
  canReadTask,
  hasReadRestrictions,
  hasWriteRestrictions,
  loadCurrentAclBodyRedactor,
} from "../acl/index.js";
import type { ChangeService } from "../concepts/change-service.js";
import { leaseLive } from "../concepts/structured.js";
import type { ProjectSummary, ProjectTaskCounts } from "../contracts/rest.js";
import { LoredeskError } from "../errors.js";
import { parseActorId, projectId } from "../ids.js";
import { expireExpiredLeases } from "./lifecycle.js";
import {
  DEFAULT_KINDS,
  type ProjectCreateInput,
  type ProjectCreateResult,
  type ProjectStateName,
  type TaskStateName,
} from "./types.js";

const KIND = /^[a-z][a-z0-9_-]*$/;

/** Throws INVALID_KIND unless kinds is a non-empty list of unique slugs. */
export function validateKinds(kinds: readonly string[]): void {
  if (kinds.length === 0 || kinds.length > 10) {
    throw new LoredeskError("INVALID_KIND", "kinds must list 1-10 kinds", { kinds });
  }
  for (const kind of kinds) {
    if (!KIND.test(kind) || kind.length > 40) {
      throw new LoredeskError("INVALID_KIND", `Kind '${kind}' must match [a-z][a-z0-9_-]*`, {
        kinds,
      });
    }
  }
  if (new Set(kinds).size !== kinds.length) {
    throw new LoredeskError("INVALID_KIND", "kinds must be unique", { kinds });
  }
}

/** Projects are concepts of type Project with structured fields in the projects table. */
export class ProjectService {
  readonly #changes: ChangeService;

  constructor(options: { changes: ChangeService }) {
    this.#changes = options.changes;
  }

  async projectCreate(
    actor: string,
    input: ProjectCreateInput,
    options: { acl?: AclView | null } = {},
  ): Promise<ProjectCreateResult> {
    const id = projectId(input.slug);
    const kinds = input.kinds ?? [...DEFAULT_KINDS];
    validateKinds(kinds);
    if (input.owner !== undefined) parseActorId(input.owner);
    const acl = hasWriteRestrictions(options.acl) ? options.acl : null;
    if (acl !== null) {
      const access = acl.accessFor(id);
      if (access === "none") {
        throw new LoredeskError("NOT_FOUND", `${id} does not exist`, { id });
      }
      if (access === "read") {
        throw new LoredeskError("FORBIDDEN", `Write access denied for '${id}'`, { id });
      }
    }
    return this.#changes.transact(actor, "task", `create project ${id}`, async (scope) => {
      const existing = await scope.load(id);
      if (existing) {
        // ASSUMPTION: like write without expected_version, creating an existing project conflicts.
        throw new LoredeskError("VERSION_CONFLICT", `${id} already exists`, {
          id,
          current_version: existing.row.version,
        });
      }
      const project: { state: "active"; kinds: string[]; owner?: string } = {
        state: "active",
        kinds,
      };
      if (input.owner !== undefined) project.owner = input.owner;
      const version = await scope.put(id, {
        type: "Project",
        title: input.title,
        tags: input.tags ?? [],
        extra: {},
        status: "published",
        body: input.goal,
        project,
      });
      await scope.event("project.created", id, {
        title: input.title,
        kinds,
        owner: input.owner ?? null,
      });
      return { id, version };
    });
  }

  /** Lists all projects with live task counts by state (finalising expired leases first). */
  async listProjects(options: { acl?: AclView | null } = {}): Promise<ProjectSummary[]> {
    await expireExpiredLeases(this.#changes);
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    return this.#changes.readOnly(async (db, now) => {
      const rawRows = await db.all<{
        concept_id: string;
        title: string | null;
        description: string | null;
        state: ProjectStateName;
        owner: string | null;
        kinds: string;
        updated_at: string;
      }>(
        `SELECT p.concept_id, c.title, c.description, p.state, p.owner, p.kinds, c.updated_at
         FROM projects p
         JOIN concepts c ON c.id = p.concept_id
         ORDER BY CASE p.state WHEN 'active' THEN 0 WHEN 'done' THEN 1 ELSE 2 END, c.updated_at DESC, p.concept_id ASC`,
      );
      const rows = acl ? rawRows.filter((row) => acl.canRead(row.concept_id)) : rawRows;
      const taskRows = await db.all<{
        concept_id: string;
        project_id: string;
        state: TaskStateName;
        lease_until: string | null;
      }>(
        "SELECT concept_id, project_id, state, lease_until FROM tasks WHERE project_id IS NOT NULL",
      );

      const countsByProject = new Map<string, ProjectTaskCounts>();
      for (const t of taskRows) {
        if (acl && !canReadTask(acl, t.concept_id, t.project_id)) continue;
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

      const bodyRedactor = acl ? await loadCurrentAclBodyRedactor(db, acl) : undefined;

      return rows.map((row) => {
        const redact = bodyRedactor?.isReadOnlyLive(row.concept_id) ?? false;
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
        if (row.title !== null) {
          summary.title = redact && bodyRedactor ? bodyRedactor.redactText(row.title) : row.title;
        }
        if (row.description !== null) {
          summary.description =
            redact && bodyRedactor ? bodyRedactor.redactText(row.description) : row.description;
        }
        if (row.owner !== null) summary.owner = row.owner;
        return summary;
      });
    });
  }
}
