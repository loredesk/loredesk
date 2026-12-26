import {
  assertNoDueInTaskUpdate,
  buildTaskUiUrl,
  type Desk,
  importFiles,
  isPublicReadTool,
  LoredeskError,
  MAX_MCP_IMPORT_FILE_BYTES,
  MAX_MCP_IMPORT_FILES,
  MAX_MCP_IMPORT_TOTAL_BYTES,
  PUBLIC_READ_ONLY_MESSAGE,
  renderBundle,
  SLEEPER_TOOL_CONTRACTS,
  type SleeperToolName,
  type SleepOp,
  stripUndefined,
  TOOL_CONTRACTS,
  type ToolName,
} from "@loredesk/core";
import { createTarGz } from "../rest/tar.js";

function attachTaskUrl<T extends { id: string }>(
  result: T,
  uiBaseUrl: string | undefined,
): T & { url?: string } {
  const url = buildTaskUiUrl(uiBaseUrl, result.id);
  return url !== undefined ? { ...result, url } : result;
}

function attachTaskListUrls<T extends { tasks: Array<{ id: string }> }>(
  result: T,
  uiBaseUrl: string | undefined,
): T {
  if (!uiBaseUrl?.trim()) return result;
  return {
    ...result,
    tasks: result.tasks.map((task) => attachTaskUrl(task, uiBaseUrl)),
  };
}

function attachReadTaskUrls<T extends { concepts: Array<{ id: string }> }>(
  result: T,
  uiBaseUrl: string | undefined,
): T {
  if (!uiBaseUrl?.trim()) return result;
  return {
    ...result,
    concepts: result.concepts.map((concept) =>
      concept.id.startsWith("tasks/") ? attachTaskUrl(concept, uiBaseUrl) : concept,
    ),
  };
}

function isToolName(name: string): name is ToolName {
  return Object.hasOwn(TOOL_CONTRACTS, name);
}

function isSleeperToolName(name: string): name is SleeperToolName {
  return Object.hasOwn(SLEEPER_TOOL_CONTRACTS, name);
}

export interface CallPublicReadToolOptions {
  /** Optional base URL used to build clickable Web UI links for tasks. */
  uiBaseUrl?: string;
}

/**
 * Validates arguments against the shared zod contract and dispatches an anonymous
 * `public-read` tool call to `desk.publicRead`. Any tool outside `PUBLIC_READ_TOOLS`
 * (including unknown/future tools) is rejected with `PUBLIC_READ_ONLY`.
 */
export async function callPublicReadTool(
  desk: Desk,
  name: string,
  rawArgs: unknown,
  options: CallPublicReadToolOptions = {},
): Promise<unknown> {
  if (!isPublicReadTool(name)) {
    throw new LoredeskError("PUBLIC_READ_ONLY", PUBLIC_READ_ONLY_MESSAGE);
  }
  const args = rawArgs ?? {};

  switch (name) {
    case "orient": {
      TOOL_CONTRACTS.orient.input.parse(args);
      return desk.publicRead.orient();
    }
    case "search": {
      const input = TOOL_CONTRACTS.search.input.parse(args);
      return desk.publicRead.search(stripUndefined(input));
    }
    case "read": {
      const input = TOOL_CONTRACTS.read.input.parse(args);
      return attachReadTaskUrls(
        await desk.publicRead.read(stripUndefined(input)),
        options.uiBaseUrl,
      );
    }
    case "concept_list": {
      const input = TOOL_CONTRACTS.concept_list.input.parse(args);
      const concepts = await desk.publicRead.listConcepts(stripUndefined(input));
      return { concepts };
    }
    case "project_list": {
      TOOL_CONTRACTS.project_list.input.parse(args);
      const projects = await desk.publicRead.listProjects();
      return { projects };
    }
    case "project_roadmap": {
      const input = TOOL_CONTRACTS.project_roadmap.input.parse(args);
      return desk.publicRead.projectRoadmap(stripUndefined(input));
    }
    case "task_list": {
      const input = TOOL_CONTRACTS.task_list.input.parse(args);
      return attachTaskListUrls(
        await desk.publicRead.listTasksPage(stripUndefined(input)),
        options.uiBaseUrl,
      );
    }
    case "agent_coordination": {
      const input = TOOL_CONTRACTS.agent_coordination.input.parse(args);
      return desk.publicRead.getAgentCoordination(stripUndefined(input));
    }
    case "history": {
      const input = TOOL_CONTRACTS.history.input.parse(args);
      const revisions = await desk.publicRead.history(input.id);
      return { id: input.id, revisions };
    }
    case "diff": {
      const input = TOOL_CONTRACTS.diff.input.parse(args);
      return desk.publicRead.diff(input.id, input.from, input.to);
    }
    case "changes": {
      const input = TOOL_CONTRACTS.changes.input.parse(args);
      return desk.publicRead.listChangesPage(stripUndefined(input));
    }
    case "events": {
      const input = TOOL_CONTRACTS.events.input.parse(args);
      const events = await desk.publicRead.listEvents(stripUndefined(input));
      return { events };
    }
    case "actors": {
      TOOL_CONTRACTS.actors.input.parse(args);
      const actors = await desk.publicRead.listActors();
      return { actors };
    }
  }
}

const READ_ONLY_MCP_TOOLS: ReadonlySet<ToolName> = new Set([
  "orient",
  "search",
  "read",
  "concept_list",
  "project_list",
  "project_roadmap",
  "task_list",
  "agent_coordination",
  "inbox",
  "history",
  "diff",
  "changes",
  "events",
  "actors",
  "export",
]);

export interface CallToolOptions {
  /**
   * True when the actor identity came from a validated Bearer token (HTTP or stdio `--token`).
   * Controls whether path-prefix ACL is enforced per D1 (defaults to `false`).
   */
  authenticated?: boolean;
  /** Optional OAuth 2.1 granted scopes restricting mutating tools (`mcp:write`). */
  scopes?: readonly string[];
  /** Optional override for whether a sleep LLM runner/provider is configured. */
  sleeperConfigured?: boolean;
  /** Optional base URL used to build Web UI links (e.g. `task_propose_done`). */
  uiBaseUrl?: string;
}

/**
 * Validates arguments against the shared zod contract and dispatches to core.
 * Kept strictly thin: no domain logic lives here.
 */
export async function callTool(
  desk: Desk,
  actor: string,
  name: string,
  rawArgs: unknown,
  options: CallToolOptions = {},
): Promise<unknown> {
  const args = rawArgs ?? {};

  const acl = options.authenticated ? await desk.acl.viewFor(actor) : null;

  if (isSleeperToolName(name)) {
    if (options.scopes !== undefined && !options.scopes.includes("mcp:write")) {
      throw new LoredeskError("FORBIDDEN", "OAuth token lacks required 'mcp:write' scope");
    }
    switch (name) {
      case "sleep_begin": {
        const input = SLEEPER_TOOL_CONTRACTS.sleep_begin.input.parse(args);
        return desk.sleep.begin(actor, stripUndefined(input), { acl });
      }
      case "sleep_apply": {
        const input = SLEEPER_TOOL_CONTRACTS.sleep_apply.input.parse(args);
        return desk.sleep.apply(
          actor,
          {
            sleep_id: input.sleep_id,
            ops: input.ops.map((op) => stripUndefined(op) as SleepOp),
          },
          { acl },
        );
      }
      case "sleep_end": {
        const input = SLEEPER_TOOL_CONTRACTS.sleep_end.input.parse(args);
        return desk.sleep.end(actor, input, { acl });
      }
    }
  }

  if (!isToolName(name)) {
    throw new LoredeskError("NOT_FOUND", `Unknown tool: ${name}`, { tool: name });
  }

  if (options.scopes !== undefined) {
    const isSleepReviewRead =
      name === "sleep_review" &&
      typeof args === "object" &&
      args !== null &&
      (args as { action?: unknown }).action === "list";
    if (!READ_ONLY_MCP_TOOLS.has(name) && !isSleepReviewRead) {
      if (!options.scopes.includes("mcp:write")) {
        throw new LoredeskError("FORBIDDEN", "OAuth token lacks required 'mcp:write' scope");
      }
    } else if (!options.scopes.includes("mcp:read") && !options.scopes.includes("mcp:write")) {
      throw new LoredeskError("FORBIDDEN", "OAuth token lacks required 'mcp:read' scope");
    }
  }

  switch (name) {
    case "orient": {
      TOOL_CONTRACTS.orient.input.parse(args);
      return desk.inbox.orient(actor, {
        acl,
        ...(options.sleeperConfigured !== undefined
          ? { sleeperConfigured: options.sleeperConfigured }
          : {}),
      });
    }
    case "search": {
      const input = TOOL_CONTRACTS.search.input.parse(args);
      return desk.search.search(stripUndefined(input), { acl });
    }
    case "read": {
      const input = TOOL_CONTRACTS.read.input.parse(args);
      return attachReadTaskUrls(
        await desk.changes.read(stripUndefined(input), { acl }),
        options.uiBaseUrl,
      );
    }
    case "write": {
      const input = TOOL_CONTRACTS.write.input.parse(args);
      const result = await desk.changes.write(actor, stripUndefined(input), { acl });
      return {
        id: result.id,
        version: result.version,
        status: result.status,
        broken_links: result.broken_links,
      };
    }
    case "concept_list": {
      const input = TOOL_CONTRACTS.concept_list.input.parse(args);
      const concepts = await desk.changes.listConcepts(stripUndefined(input), { acl });
      return { concepts };
    }
    case "project_list": {
      TOOL_CONTRACTS.project_list.input.parse(args);
      const projects = await desk.projects.listProjects({ acl });
      return { projects };
    }
    case "project_create": {
      const input = TOOL_CONTRACTS.project_create.input.parse(args);
      return desk.projects.projectCreate(actor, stripUndefined(input), { acl });
    }
    case "project_roadmap": {
      const input = TOOL_CONTRACTS.project_roadmap.input.parse(args);
      return desk.tasks.projectRoadmap(stripUndefined(input), { acl });
    }
    case "task_list": {
      const input = TOOL_CONTRACTS.task_list.input.parse(args);
      return attachTaskListUrls(
        await desk.tasks.listTasksPage(stripUndefined(input), { acl, actor }),
        options.uiBaseUrl,
      );
    }
    case "task_create": {
      const input = TOOL_CONTRACTS.task_create.input.parse(args);
      const { refs, ...rest } = input;
      const created = await desk.tasks.taskCreate(
        actor,
        {
          ...stripUndefined(rest),
          ...(refs !== undefined ? { refs: refs.map(stripUndefined) } : {}),
        },
        { acl },
      );
      return attachTaskUrl(created, options.uiBaseUrl);
    }
    case "task_claim": {
      const input = TOOL_CONTRACTS.task_claim.input.parse(args);
      const claimed = await desk.tasks.taskClaim(actor, stripUndefined(input), { acl });
      const url = buildTaskUiUrl(options.uiBaseUrl, claimed.task.id);
      return url !== undefined ? { ...claimed, url } : claimed;
    }
    case "task_update": {
      assertNoDueInTaskUpdate(args);
      const input = TOOL_CONTRACTS.task_update.input.parse(args);
      const { refs_add, ...rest } = input;
      const updated = await desk.tasks.taskUpdate(
        actor,
        {
          ...stripUndefined(rest),
          ...(refs_add !== undefined ? { refs_add: refs_add.map(stripUndefined) } : {}),
        },
        { acl },
      );
      return attachTaskUrl(updated, options.uiBaseUrl);
    }
    case "agent_coordination": {
      const input = TOOL_CONTRACTS.agent_coordination.input.parse(args);
      return desk.coordination.getAgentCoordination(stripUndefined(input), { acl });
    }
    case "task_handoff": {
      const input = TOOL_CONTRACTS.task_handoff.input.parse(args);
      const handedOff = await desk.tasks.taskHandoff(actor, stripUndefined(input), { acl });
      return attachTaskUrl(handedOff, options.uiBaseUrl);
    }
    case "task_propose_done": {
      const input = TOOL_CONTRACTS.task_propose_done.input.parse(args);
      const proposed = await desk.tasks.taskProposeDone(actor, stripUndefined(input), {
        acl,
        ...(options.uiBaseUrl !== undefined ? { uiBaseUrl: options.uiBaseUrl } : {}),
      });
      return attachTaskUrl(proposed, options.uiBaseUrl);
    }
    case "task_reorder": {
      const input = TOOL_CONTRACTS.task_reorder.input.parse(args);
      return desk.tasks.taskReorder(actor, stripUndefined(input), { acl });
    }
    case "inbox": {
      const input = TOOL_CONTRACTS.inbox.input.parse(args);
      return desk.inbox.inbox(actor, stripUndefined(input), { acl });
    }
    case "scratch": {
      const input = TOOL_CONTRACTS.scratch.input.parse(args);
      return desk.scratch.scratch(actor, stripUndefined(input), { acl });
    }
    case "history": {
      const input = TOOL_CONTRACTS.history.input.parse(args);
      const revisions = await desk.changes.history(input.id, { acl });
      return { id: input.id, revisions };
    }
    case "diff": {
      const input = TOOL_CONTRACTS.diff.input.parse(args);
      return desk.changes.diff(input.id, input.from, input.to, { acl });
    }
    case "changes": {
      const input = TOOL_CONTRACTS.changes.input.parse(args);
      return desk.changes.listChangesPage(stripUndefined(input), { acl });
    }
    case "revert": {
      const input = TOOL_CONTRACTS.revert.input.parse(args);
      const { target, ...revertOptions } = input;
      return desk.changes.revert(actor, target, { ...stripUndefined(revertOptions), acl });
    }
    case "tag": {
      const input = TOOL_CONTRACTS.tag.input.parse(args);
      return desk.changes.tag(actor, input.name);
    }
    case "events": {
      const input = TOOL_CONTRACTS.events.input.parse(args);
      const events = await desk.changes.listEvents(stripUndefined(input), { acl });
      return { events };
    }
    case "actors": {
      TOOL_CONTRACTS.actors.input.parse(args);
      const [actors, aclRules] = await Promise.all([
        desk.actors.listActors(),
        desk.acl.listVisibleTo(actor),
      ]);
      return { actors, acl: aclRules };
    }
    case "export": {
      const input = TOOL_CONTRACTS.export.input.parse(args);
      const rendered = await renderBundle(
        desk.storage,
        stripUndefined({
          clock: desk.clock,
          asOf: input.as_of,
          includeDrafts: input.include_drafts,
          acl,
        }),
      );
      const archive = createTarGz(rendered.files, desk.clock.now());
      return {
        filename: "loredesk-export.tar.gz",
        content_type: "application/gzip",
        encoding: "base64",
        data: Buffer.from(archive).toString("base64"),
      };
    }
    case "okf_import": {
      const input = TOOL_CONTRACTS.okf_import.input.parse(args);
      if (input.files.length > MAX_MCP_IMPORT_FILES) {
        throw new LoredeskError(
          "PAYLOAD_TOO_LARGE",
          `okf_import exceeds maximum file count (${MAX_MCP_IMPORT_FILES})`,
          { max_files: MAX_MCP_IMPORT_FILES, count: input.files.length },
        );
      }
      let totalBytes = 0;
      for (const file of input.files) {
        const fileBytes = Buffer.byteLength(file.content, "utf8");
        if (fileBytes > MAX_MCP_IMPORT_FILE_BYTES) {
          throw new LoredeskError(
            "PAYLOAD_TOO_LARGE",
            `File '${file.path}' exceeds maximum size (${MAX_MCP_IMPORT_FILE_BYTES} bytes)`,
            { path: file.path, bytes: fileBytes, max_file_bytes: MAX_MCP_IMPORT_FILE_BYTES },
          );
        }
        totalBytes += fileBytes;
        if (totalBytes > MAX_MCP_IMPORT_TOTAL_BYTES) {
          throw new LoredeskError(
            "PAYLOAD_TOO_LARGE",
            `okf_import exceeds maximum total size (${MAX_MCP_IMPORT_TOTAL_BYTES} bytes)`,
            { bytes: totalBytes, max_total_bytes: MAX_MCP_IMPORT_TOTAL_BYTES },
          );
        }
      }
      const onExisting = input.conflict_policy === "overwrite" ? "update" : "skip";
      return importFiles(desk.changes, actor, input.files, {
        onExisting,
        dryRun: input.dry_run === true,
        strictPaths: true,
        acl,
        ...(input.prefix !== undefined ? { prefix: input.prefix } : {}),
        ...(input.log !== undefined ? { log: input.log } : {}),
      });
    }
    case "sleep_review": {
      const input = TOOL_CONTRACTS.sleep_review.input.parse(args);
      switch (input.action) {
        case "list":
          return desk.sleep.brief({
            ...stripUndefined({
              status: input.status,
              kind: input.kind,
              limit: input.limit,
            }),
            acl,
            ...(options.sleeperConfigured !== undefined
              ? { sleeperConfigured: options.sleeperConfigured }
              : {}),
          });
        case "approve": {
          if (!input.proposal_id) {
            throw new LoredeskError(
              "INVALID_INPUT",
              "sleep_review action 'approve' requires 'proposal_id'",
            );
          }
          return desk.sleep.approveProposal(
            actor,
            stripUndefined({
              proposal_id: input.proposal_id,
              edited_body: input.edited_body,
              edited_title: input.edited_title,
              note: input.note,
            }),
            { acl },
          );
        }
        case "reject": {
          if (!input.proposal_id) {
            throw new LoredeskError(
              "INVALID_INPUT",
              "sleep_review action 'reject' requires 'proposal_id'",
            );
          }
          return desk.sleep.rejectProposal(
            actor,
            stripUndefined({
              proposal_id: input.proposal_id,
              reason: input.reason,
            }),
            { acl },
          );
        }
        case "approve_safe": {
          return desk.sleep.approveSafeProposals(
            actor,
            {
              ...(input.proposal_ids !== undefined ? { proposal_ids: input.proposal_ids } : {}),
              // MCP approve_safe ALWAYS enforces only_safe: true.
              only_safe: true,
            },
            { acl },
          );
        }
        case "revert": {
          if (!input.proposal_id) {
            throw new LoredeskError(
              "INVALID_INPUT",
              "sleep_review action 'revert' requires 'proposal_id'",
            );
          }
          return desk.sleep.revertProposal(
            actor,
            stripUndefined({
              proposal_id: input.proposal_id,
              log: input.log,
            }),
            { acl },
          );
        }
      }
    }
  }
}
