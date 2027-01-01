import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import {
  type AclView,
  type AclVisibility,
  canReadConceptState,
  createEventAclContext,
  createHistoricalAclVisibility,
  hasReadRestrictions,
  loadCurrentAclBodyRedactor,
  loadCurrentAclVisibility,
  loadHistoricalAclBodyRedactor,
} from "../acl/index.js";
import { systemClock } from "../clock.js";
import { conceptsAt, readAuthorOfRevision, resolveAsOf } from "../concepts/asof.js";
import {
  type ConceptRow,
  conceptFromState,
  DEFAULT_CONCEPT_SALIENCE,
  DEFAULT_LINK_WEIGHT,
  loadSectionDescriptions,
  loadState,
} from "../concepts/change-service.js";
import { currentTaskFields } from "../concepts/structured.js";
import type { Concept } from "../concepts/types.js";
import {
  type ConceptExportMetadata,
  conceptToDocument,
  type ExportLinkMetadata,
  serializeConceptFile,
} from "../frontmatter.js";
import { formatChangeId, parseChangeId } from "../ids.js";
import { linksOrderColumn } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import { summarizeEvent } from "../tasks/inbox-service.js";
import {
  type ExportBundleOptions,
  type ExportBundleResult,
  OKF_VERSION,
  type RenderBundleOptions,
  type RenderedBundle,
} from "./types.js";

interface LogEventRow {
  seq: number;
  at: string;
  actor: string | null;
  kind: string;
  concept_id: string | null;
  payload: string;
  title: string | null;
}

function cleanSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeFolderKey(folder: string): string {
  return folder.replace(/^\/+/, "").replace(/\/+$/, "");
}

export function renderIndex(
  concepts: readonly Concept[],
  options: Pick<RenderBundleOptions, "sectionDescriptions" | "title" | "description">,
): string {
  const title = options.title ?? "Knowledge Index";
  const frontmatter: Record<string, unknown> = { okf_version: OKF_VERSION, title };
  if (options.description !== undefined && options.description.trim() !== "") {
    frontmatter.description = options.description;
  }

  const descriptions = new Map<string, string>();
  if (options.sectionDescriptions) {
    for (const [key, value] of Object.entries(options.sectionDescriptions)) {
      const normalized = normalizeFolderKey(key);
      if (normalized !== "" && value.trim() !== "") descriptions.set(normalized, value.trim());
    }
  }

  const rootConcepts: Concept[] = [];
  const byFolder = new Map<string, Concept[]>();
  for (const concept of concepts) {
    const slash = concept.id.lastIndexOf("/");
    if (slash === -1) {
      rootConcepts.push(concept);
    } else {
      const folder = concept.id.slice(0, slash);
      let list = byFolder.get(folder);
      if (!list) {
        list = [];
        byFolder.set(folder, list);
      }
      list.push(concept);
    }
  }

  const formatItem = (concept: Concept): string => {
    const label = concept.title ? cleanSingleLine(concept.title) : concept.id;
    const badge =
      concept.status === "draft"
        ? " *(draft)*"
        : concept.status === "archived"
          ? " *(archived)*"
          : "";
    const desc =
      concept.description && concept.description.trim() !== ""
        ? ` — ${cleanSingleLine(concept.description)}`
        : "";
    return `- [${label}](${concept.id}.md)${badge}${desc}`;
  };

  const lines: string[] = [`# ${title}`];
  if (options.description !== undefined && options.description.trim() !== "") {
    lines.push("", options.description.trim());
  }
  if (rootConcepts.length > 0) {
    lines.push("");
    for (const concept of rootConcepts) lines.push(formatItem(concept));
  }

  const folders = [...byFolder.keys()].sort((a, b) => a.localeCompare(b));
  for (const folder of folders) {
    lines.push("", `## ${folder}/`);
    const sectionDesc = descriptions.get(folder);
    if (sectionDesc !== undefined) lines.push("", sectionDesc);
    lines.push("");
    for (const concept of byFolder.get(folder) ?? []) {
      lines.push(formatItem(concept));
    }
  }

  const yaml = stringify(frontmatter, { lineWidth: 0 });
  return `---\n${yaml}---\n\n${lines.join("\n")}\n`;
}

function formatEventSummary(row: LogEventRow): string {
  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  switch (row.kind) {
    case "concept.written": {
      const change = typeof payload.change === "string" ? payload.change : "";
      const version = typeof payload.version === "number" ? `v${payload.version}` : "";
      const meta = [change, version].filter(Boolean).join(", ");
      if (payload.deleted === true) return meta ? `deleted (${meta})` : "deleted";
      const status = typeof payload.status === "string" ? payload.status : "";
      const detail = [meta, status].filter(Boolean).join(", ");
      return detail ? `written (${detail})` : "written";
    }
    case "concept.status_changed": {
      const from = String(payload.from ?? "");
      const to = String(payload.to ?? "");
      const change = typeof payload.change === "string" ? ` (${payload.change})` : "";
      return `status ${from} → ${to}${change}`;
    }
    case "change.reverted": {
      const target = typeof payload.target === "string" ? payload.target : "";
      const change = typeof payload.change === "string" ? ` (${payload.change})` : "";
      return target ? `reverted ${target}${change}` : `reverted${change}`;
    }
    case "project.created": {
      const title = cleanSingleLine(String(payload.title ?? row.title ?? row.concept_id ?? ""));
      return `created project "${title}"`;
    }
    case "sleep.committed": {
      const sleepId = payload.sleep_id !== undefined ? `#${String(payload.sleep_id)}` : "";
      const change = typeof payload.change === "string" ? ` (${payload.change})` : "";
      const applied = typeof payload.applied === "number" ? payload.applied : 0;
      const conflicts = typeof payload.conflicts === "number" ? payload.conflicts : 0;
      return `committed sleep ${sleepId}${change}: ${applied} applied, ${conflicts} conflicts`.trim();
    }
    case "sleep.aborted": {
      const sleepId = payload.sleep_id !== undefined ? `#${String(payload.sleep_id)}` : "";
      const reason = typeof payload.reason === "string" ? ` (${payload.reason})` : "";
      return `aborted sleep ${sleepId}${reason}`.trim();
    }
    case "sleep.due":
      return summarizeEvent(row);
    default:
      return summarizeEvent(row);
  }
}

function renderLog(events: readonly LogEventRow[], exportedIds: ReadonlySet<string>): string {
  const lines: string[] = ["# Change Log"];
  if (events.length === 0) {
    lines.push("", "No events recorded.");
    return `${lines.join("\n")}\n`;
  }

  let currentDay = "";
  for (const event of events) {
    const day = event.at.slice(0, 10);
    if (day !== currentDay) {
      currentDay = day;
      lines.push("", `## ${day}`, "");
    }
    const time = event.at.length >= 19 ? `${event.at.slice(11, 19)}Z` : event.at;
    const actor = event.actor ?? "system";
    let target = "";
    if (event.concept_id !== null) {
      target = exportedIds.has(event.concept_id)
        ? ` [${event.concept_id}](${event.concept_id}.md)`
        : ` \`${event.concept_id}\``;
    }
    const summary = formatEventSummary(event);
    lines.push(`- \`${time}\` **${event.kind}**${target} (${actor}) — ${summary}`);
  }
  return `${lines.join("\n")}\n`;
}

async function loadEvents(
  storage: Storage,
  asOfChangeId: number | undefined,
  hiddenDraftIds: ReadonlySet<string>,
  acl: AclView | null,
  currentVisibility?: AclVisibility,
): Promise<LogEventRow[]> {
  let rows: LogEventRow[];
  if (asOfChangeId === undefined) {
    rows = await storage.all<LogEventRow>(
      `SELECT e.seq, e.at, e.actor, e.kind, e.concept_id, e.payload, c.title
       FROM events e
       LEFT JOIN concepts c ON c.id = e.concept_id
       ORDER BY e.at DESC, e.seq DESC`,
    );
  } else if (asOfChangeId === 0) {
    rows = [];
  } else {
    const changeRow = await storage.get<{ at: string }>("SELECT at FROM changes WHERE id = ?", [
      asOfChangeId,
    ]);
    const cutoffAt = changeRow?.at;
    if (!cutoffAt) return [];

    // Select ascending up to cutoffAt so we can cut off events from later changes that
    // happened at the exact same timestamp (common with fake clocks in tests).
    const asc = await storage.all<LogEventRow>(
      `SELECT e.seq, e.at, e.actor, e.kind, e.concept_id, e.payload, c.title
       FROM events e
       LEFT JOIN concepts c ON c.id = e.concept_id
       WHERE e.at <= ?
       ORDER BY e.seq ASC`,
      [cutoffAt],
    );
    let stopSeq = Number.POSITIVE_INFINITY;
    for (const row of asc) {
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      if (typeof payload.change === "string") {
        const cid = parseChangeId(payload.change);
        if (cid !== undefined && cid > asOfChangeId) {
          stopSeq = row.seq;
          break;
        }
      }
    }
    rows = asc
      .filter((row) => row.seq < stopSeq)
      .sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq);
  }

  const afterDrafts =
    hiddenDraftIds.size === 0
      ? rows
      : rows.filter((row) => row.concept_id === null || !hiddenDraftIds.has(row.concept_id));

  if (acl === null) return afterDrafts;

  const eventCtx = await createEventAclContext(storage, acl, currentVisibility);
  const visibleRows: LogEventRow[] = [];
  for (const row of afterDrafts) {
    const rawPayload = JSON.parse(row.payload) as Record<string, unknown>;
    const cleanPayload = await eventCtx.sanitizeEventPayload(row.kind, row.concept_id, rawPayload);
    if (cleanPayload === undefined) continue;
    visibleRows.push({ ...row, payload: JSON.stringify(cleanPayload) });
  }
  return visibleRows;
}

/**
 * Renders the desk (now or `asOf`) as an in-memory OKF v0.2 bundle: concept `.md` files
 * plus regenerated `index.md` (`okf_version: "0.2"`) and `log.md` (from events, newest first).
 */
export async function renderBundle(
  storage: Storage,
  options: RenderBundleOptions = {},
): Promise<RenderedBundle> {
  const includeDrafts = options.includeDrafts ?? false;
  const now = (options.clock ?? systemClock).now();
  const acl = hasReadRestrictions(options.acl) ? options.acl : null;

  let asOfChangeId: number | undefined;
  const concepts: Concept[] = [];
  const hiddenDraftIds = new Set<string>();
  const aclHiddenIds = new Set<string>();
  let currentVisibility: AclVisibility | undefined;

  if (options.asOf !== undefined) {
    asOfChangeId = await resolveAsOf(storage, options.asOf);
    const historical = asOfChangeId === 0 ? [] : await conceptsAt(storage, asOfChangeId);
    const histVisibility = acl ? createHistoricalAclVisibility(acl, historical) : undefined;
    const bodyRedactor = acl
      ? await loadHistoricalAclBodyRedactor(storage, acl, historical, asOfChangeId)
      : undefined;
    for (const item of historical) {
      if (acl && !canReadConceptState(acl, item.id, item.state)) {
        continue;
      }
      if (!includeDrafts && item.state.status === "draft") {
        hiddenDraftIds.add(item.id);
        continue;
      }
      const exportState = bodyRedactor
        ? bodyRedactor.redactStateIfReadOnly(item.id, item.state)
        : item.state;
      const concept = conceptFromState(
        item.id,
        exportState,
        { author: item.author, version: item.version, updated_at: item.at },
        [],
      );
      if (exportState.task !== undefined) {
        // Leases are operational and not exported in OKF frontmatter.
        if (!histVisibility) {
          concept.task = { ...exportState.task, ready: true };
        } else {
          const task = exportState.task;
          const filteredTask: Concept["task"] = {
            kind: task.kind,
            state: task.state,
            created_by: task.created_by,
            depends_on: task.depends_on.filter((dep) => histVisibility.canReadId(dep)),
            priority: task.priority,
            refs: histVisibility.filterTaskRefs(task.refs, item.id),
            ready: true,
          };
          if (task.assignee !== undefined) filteredTask.assignee = task.assignee;
          if (task.project !== undefined && histVisibility.canReadId(task.project)) {
            filteredTask.project = task.project;
          }
          if (task.parent !== undefined && histVisibility.canReadId(task.parent)) {
            filteredTask.parent = task.parent;
          }
          if (task.blocks !== undefined && histVisibility.canReadId(task.blocks)) {
            filteredTask.blocks = task.blocks;
          }
          if (task.due !== undefined) filteredTask.due = task.due;
          if (task.remind_at !== undefined) filteredTask.remind_at = task.remind_at;
          if (task.recur !== undefined) filteredTask.recur = task.recur;
          if (task.result !== undefined) filteredTask.result = task.result;
          concept.task = filteredTask;
        }
      }
      concepts.push(concept);
    }
  } else {
    currentVisibility = acl ? await loadCurrentAclVisibility(storage, acl) : undefined;
    const bodyRedactor = acl
      ? await loadCurrentAclBodyRedactor(storage, acl, currentVisibility)
      : undefined;
    const rows = await storage.all<ConceptRow>("SELECT * FROM concepts ORDER BY id");
    for (const row of rows) {
      if (currentVisibility && !currentVisibility.canReadId(row.id)) {
        continue;
      }
      if (!includeDrafts && row.status === "draft") {
        hiddenDraftIds.add(row.id);
        continue;
      }
      const state = await loadState(storage, row);
      if (acl && !canReadConceptState(acl, row.id, state)) {
        aclHiddenIds.add(row.id);
        continue;
      }
      const author = await readAuthorOfRevision(storage, row.id, row.version, row.author);
      const exportState = bodyRedactor ? bodyRedactor.redactStateIfReadOnly(row.id, state) : state;
      const concept = conceptFromState(
        row.id,
        exportState,
        { author, version: row.version, updated_at: row.updated_at },
        [],
      );
      if (exportState.task !== undefined) {
        concept.task = await currentTaskFields(
          storage,
          row.id,
          exportState.task,
          now,
          currentVisibility,
        );
      }
      concepts.push(concept);
    }
  }

  const exportedIds = new Set<string>(concepts.map((c) => c.id));
  const salienceById = new Map<string, number>();
  const linkMetaBySrc = new Map<string, ExportLinkMetadata[]>();

  // Operational salience and live link metadata are not historically versioned, so only
  // current-state (non-asOf) exports include `loredesk.salience` and `loredesk.links`.
  if (options.asOf === undefined && concepts.length > 0) {
    const statRows = await storage.all<{ concept_id: string; salience: number }>(
      "SELECT concept_id, salience FROM concept_stats WHERE salience <> ?",
      [DEFAULT_CONCEPT_SALIENCE],
    );
    for (const row of statRows) {
      if (exportedIds.has(row.concept_id) && row.salience !== DEFAULT_CONCEPT_SALIENCE) {
        salienceById.set(row.concept_id, row.salience);
      }
    }

    const ordCol = linksOrderColumn(storage.dialect);
    const linkRows = await storage.all<{
      src: string;
      dst: string;
      weight: number;
      kind: string | null;
    }>(
      `SELECT src, dst, weight, kind
       FROM links
       WHERE weight <> ? OR kind IS NOT NULL
       ORDER BY src ASC, ${ordCol} ASC`,
      [DEFAULT_LINK_WEIGHT],
    );

    const groupedBySrc = new Map<string, Map<string, { weight: number; kind: string | null }>>();
    for (const row of linkRows) {
      if (!exportedIds.has(row.src)) continue;
      if (hiddenDraftIds.has(row.dst)) continue;
      if (aclHiddenIds.has(row.dst)) continue;
      if (currentVisibility && !currentVisibility.canReadId(row.dst)) continue;

      const kind = row.kind !== null && row.kind.trim() !== "" ? row.kind : null;
      if (row.weight === DEFAULT_LINK_WEIGHT && kind === null) continue;

      let byDst = groupedBySrc.get(row.src);
      if (!byDst) {
        byDst = new Map();
        groupedBySrc.set(row.src, byDst);
      }
      const prev = byDst.get(row.dst);
      if (!prev) {
        byDst.set(row.dst, { weight: row.weight, kind });
      } else {
        if (row.weight > prev.weight) prev.weight = row.weight;
        if (prev.kind === null && kind !== null) prev.kind = kind;
      }
    }

    for (const [src, byDst] of groupedBySrc) {
      const entries: ExportLinkMetadata[] = [];
      const sortedDsts = [...byDst.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const dst of sortedDsts) {
        const meta = byDst.get(dst);
        if (!meta) continue;
        const item: ExportLinkMetadata = { to: dst };
        if (meta.weight !== DEFAULT_LINK_WEIGHT) item.weight = meta.weight;
        if (meta.kind !== null) item.kind = meta.kind;
        entries.push(item);
      }
      if (entries.length > 0) {
        linkMetaBySrc.set(src, entries);
      }
    }
  }

  const files = new Map<string, string>();
  for (const concept of concepts) {
    let metadata: ConceptExportMetadata | undefined;
    if (options.asOf === undefined) {
      const salience = salienceById.get(concept.id);
      const links = linkMetaBySrc.get(concept.id);
      if (salience !== undefined || links !== undefined) {
        metadata = {};
        if (salience !== undefined) metadata.salience = salience;
        if (links !== undefined) metadata.links = links;
      }
    }
    files.set(`${concept.id}.md`, serializeConceptFile(conceptToDocument(concept, metadata)));
  }

  const events = await loadEvents(storage, asOfChangeId, hiddenDraftIds, acl, currentVisibility);
  const sectionDescriptions =
    options.sectionDescriptions ?? (await loadSectionDescriptions(storage));
  files.set("index.md", renderIndex(concepts, { ...options, sectionDescriptions }));
  files.set("log.md", renderLog(events, exportedIds));

  const result: RenderedBundle = {
    files,
    concepts: concepts.length,
    events: events.length,
  };
  if (asOfChangeId !== undefined && asOfChangeId > 0) {
    result.asOfChange = formatChangeId(asOfChangeId);
  }
  return result;
}

/**
 * Exports the desk as an OKF v0.2 bundle directory on disk: concept `.md` files,
 * regenerated `index.md` (`okf_version: "0.2"`) and `log.md` (newest first, YYYY-MM-DD).
 */
export async function exportBundle(
  storage: Storage,
  options: ExportBundleOptions,
): Promise<ExportBundleResult> {
  const rendered = await renderBundle(storage, options);
  await mkdir(options.dir, { recursive: true });

  const sortedPaths = [...rendered.files.keys()].sort((a, b) => a.localeCompare(b));
  for (const relPath of sortedPaths) {
    const content = rendered.files.get(relPath);
    if (content === undefined) continue;
    const dest = join(options.dir, relPath);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content, "utf8");
  }

  const out: ExportBundleResult = {
    dir: options.dir,
    concepts: rendered.concepts,
    files: sortedPaths,
    events: rendered.events,
  };
  if (rendered.asOfChange !== undefined) out.asOfChange = rendered.asOfChange;
  return out;
}
