import { parse, stringify } from "yaml";
import type { Concept } from "./concepts/types.js";
import { normalizeOkfVerified, parseOkfGenerated } from "./okf/v02.js";
import type { ProjectState, TaskState } from "./tasks/types.js";

export type ConceptStatus = "draft" | "published" | "archived";
export const CONCEPT_STATUSES: readonly ConceptStatus[] = ["draft", "published", "archived"];

/**
 * An OKF concept file split into the parts Loredesk stores: OKF fields that map to
 * columns, Loredesk namespaces, and everything else in `extra`, preserved as is.
 */
export interface ConceptDocument {
  /** Only OKF-required field. Undefined when the file has no usable `type`. */
  type?: string;
  title?: string;
  description?: string;
  resource?: string;
  timestamp?: string;
  tags: string[];
  /** Unknown frontmatter keys, in file order. */
  extra: Record<string, unknown>;
  /** `loredesk:` namespace (author, status, version, …). */
  loredesk?: Record<string, unknown>;
  /** `task:` namespace. */
  task?: Record<string, unknown>;
  /** `project:` namespace. */
  project?: Record<string, unknown>;
  body: string;
}

export interface ParseResult {
  document: ConceptDocument;
  /** True when the file had a frontmatter block that was used. */
  hasFrontmatter: boolean;
  warnings: string[];
}

const STRING_FIELDS = ["title", "description", "resource", "timestamp"] as const;
const NAMESPACES = ["loredesk", "task", "project"] as const;
/** Keys that never land in `extra` when they have the expected shape. */
export const MAPPED_KEYS: readonly string[] = ["type", ...STRING_FIELDS, "tags", ...NAMESPACES];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function splitFrontmatter(text: string): { yaml: string; body: string } | undefined {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = source.split("\n");
  if (lines[0]?.replace(/\r$/, "").trimEnd() !== "---") return undefined;
  for (let i = 1; i < lines.length; i++) {
    const line = (lines[i] ?? "").replace(/\r$/, "").trimEnd();
    if (line === "---" || line === "...") {
      let body = lines.slice(i + 1).join("\n");
      // One blank line after the fence is formatting, not content.
      if (body.startsWith("\r\n")) body = body.slice(2);
      else if (body.startsWith("\n")) body = body.slice(1);
      const yaml = lines
        .slice(1, i)
        .map((l) => l.replace(/\r$/, ""))
        .join("\n");
      return { yaml, body };
    }
  }
  return undefined;
}

/**
 * Parses Markdown with optional YAML frontmatter. Never throws: OKF says a bad file
 * must not fail an import, so problems become warnings and the text becomes the body.
 */
export function parseConceptFile(text: string): ParseResult {
  const warnings: string[] = [];
  const empty: ConceptDocument = { tags: [], extra: {}, body: text };
  const split = splitFrontmatter(text);
  if (!split) return { document: empty, hasFrontmatter: false, warnings };

  let data: unknown;
  try {
    data = parse(split.yaml);
  } catch (error) {
    warnings.push(`Invalid YAML frontmatter, kept as body: ${(error as Error).message}`);
    return { document: empty, hasFrontmatter: false, warnings };
  }
  if (data === null || data === undefined) data = {};
  if (!isPlainObject(data)) {
    warnings.push("Frontmatter is not a mapping, kept as body");
    return { document: empty, hasFrontmatter: false, warnings };
  }

  const document: ConceptDocument = { tags: [], extra: {}, body: split.body };
  for (const [key, value] of Object.entries(data)) {
    if (key === "type") {
      if (typeof value === "string" && value.trim() !== "") document.type = value;
      else if (typeof value === "number" || typeof value === "boolean") {
        // ASSUMPTION: a scalar non-string type is still meant as a type name.
        document.type = String(value);
        warnings.push(`'type' is not a string, read as "${document.type}"`);
      } else {
        document.extra[key] = value;
        warnings.push("'type' is missing or not a string");
      }
    } else if ((STRING_FIELDS as readonly string[]).includes(key) && typeof value === "string") {
      document[key as (typeof STRING_FIELDS)[number]] = value;
    } else if (
      key === "tags" &&
      Array.isArray(value) &&
      value.every((tag) => typeof tag === "string")
    ) {
      document.tags = value;
    } else if ((NAMESPACES as readonly string[]).includes(key) && isPlainObject(value)) {
      document[key as (typeof NAMESPACES)[number]] = value;
    } else {
      // Wrong-shaped known fields stay in extra so export writes them back unchanged.
      document.extra[key] = value;
    }
  }
  return { document, hasFrontmatter: true, warnings };
}

/** Serialises a concept back to Markdown with YAML frontmatter. */
export function serializeConceptFile(document: ConceptDocument & { type: string }): string {
  const data: Record<string, unknown> = { type: document.type };
  for (const key of STRING_FIELDS) {
    const value = document[key];
    if (value !== undefined) data[key] = value;
  }
  if (document.tags.length > 0) data.tags = document.tags;
  for (const [key, value] of Object.entries(document.extra)) {
    if (!Object.hasOwn(data, key) && value !== undefined) data[key] = value;
  }
  for (const key of NAMESPACES) {
    const value = document[key];
    if (value !== undefined && !Object.hasOwn(data, key)) data[key] = value;
  }
  const yaml = stringify(data, { lineWidth: 0 });
  return document.body === "" ? `---\n${yaml}---\n` : `---\n${yaml}---\n\n${document.body}`;
}

export function isConceptStatus(value: unknown): value is ConceptStatus {
  return typeof value === "string" && (CONCEPT_STATUSES as readonly string[]).includes(value);
}

/** Maps versioned task fields to the `task:` OKF frontmatter namespace (no derived/lease fields). */
export function taskToFrontmatter(task: TaskState): Record<string, unknown> {
  const out: Record<string, unknown> = {
    kind: task.kind,
    state: task.state,
  };
  if (task.assignee !== undefined) out.assignee = task.assignee;
  out.created_by = task.created_by;
  if (task.project !== undefined) out.project = task.project;
  if (task.parent !== undefined) out.parent = task.parent;
  if (task.blocks !== undefined) out.blocks = task.blocks;
  if (task.depends_on.length > 0) out.depends_on = [...task.depends_on];
  out.priority = task.priority;
  if (task.sort_order !== undefined) out.sort_order = task.sort_order;
  if (task.start_date !== undefined) out.start_date = task.start_date;
  if (task.due !== undefined) out.due = task.due;
  if (task.due_date !== undefined) out.due_date = task.due_date;
  if (task.remind_at !== undefined) out.remind_at = task.remind_at;
  if (task.recur !== undefined) out.recur = task.recur;
  if (task.refs.length > 0) {
    out.refs = task.refs.map((r) => {
      const ref: Record<string, unknown> = { type: r.type };
      if (r.url !== undefined) ref.url = r.url;
      if (r.name !== undefined) ref.name = r.name;
      return ref;
    });
  }
  if (task.result !== undefined) out.result = task.result;
  if (task.proposed_closure !== undefined) {
    const proposal: Record<string, unknown> = {
      result: task.proposed_closure.result,
      proposed_by: task.proposed_closure.proposed_by,
      proposed_at: task.proposed_closure.proposed_at,
    };
    if (task.proposed_closure.comment !== undefined) {
      proposal.comment = task.proposed_closure.comment;
    }
    out.proposed_closure = proposal;
  }
  return out;
}

/** Maps versioned project fields to the `project:` OKF frontmatter namespace. */
export function projectToFrontmatter(project: ProjectState): Record<string, unknown> {
  const out: Record<string, unknown> = { state: project.state };
  if (project.owner !== undefined) out.owner = project.owner;
  out.kinds = [...project.kinds];
  return out;
}

/** Outgoing link metadata entry serialized in `loredesk.links`. */
export interface ExportLinkMetadata {
  to: string;
  weight?: number;
  kind?: string;
}

/** Optional operational metadata injected into `loredesk:` during current-state OKF export. */
export interface ConceptExportMetadata {
  salience?: number;
  links?: readonly ExportLinkMetadata[];
}

const DEFAULT_EXPORT_SALIENCE = 0.5;
const DEFAULT_EXPORT_LINK_WEIGHT = 0.5;

/** Converts a Concept into an OKF v0.2 ConceptDocument ready for serializeConceptFile. */
export function conceptToDocument(
  concept: Concept,
  metadata?: ConceptExportMetadata,
): ConceptDocument & { type: string } {
  const loredesk: Record<string, unknown> = {};
  if (concept.author !== undefined) loredesk.author = concept.author;
  loredesk.status = concept.status;
  loredesk.version = concept.version;
  if (metadata !== undefined) {
    if (
      metadata.salience !== undefined &&
      Number.isFinite(metadata.salience) &&
      metadata.salience !== DEFAULT_EXPORT_SALIENCE
    ) {
      loredesk.salience = metadata.salience === 0 ? 0 : metadata.salience;
    }
    if (metadata.links !== undefined && metadata.links.length > 0) {
      const entries: Record<string, unknown>[] = [];
      const sorted = [...metadata.links].sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
      for (const link of sorted) {
        const hasNonDefaultWeight =
          link.weight !== undefined &&
          Number.isFinite(link.weight) &&
          link.weight !== DEFAULT_EXPORT_LINK_WEIGHT;
        const hasKind = typeof link.kind === "string" && link.kind.trim() !== "";
        if (!hasNonDefaultWeight && !hasKind) continue;
        const entry: Record<string, unknown> = { to: link.to };
        if (hasNonDefaultWeight && link.weight !== undefined) {
          entry.weight = link.weight === 0 ? 0 : link.weight;
        }
        if (hasKind && link.kind !== undefined) {
          entry.kind = link.kind;
        }
        entries.push(entry);
      }
      if (entries.length > 0) {
        loredesk.links = entries;
      }
    }
  }
  const extra: Record<string, unknown> = { ...concept.extra };
  if (isPlainObject(extra.loredesk)) {
    for (const [key, value] of Object.entries(extra.loredesk)) {
      if (key === "salience" || key === "links") continue;
      if (!Object.hasOwn(loredesk, key) && value !== undefined) {
        loredesk[key] = value;
      }
    }
    delete extra.loredesk;
  }

  // OKF v0.2 Breaking Change #1: emit `generated: { by, at }` instead of legacy `timestamp`.
  const existingGenerated = parseOkfGenerated(extra.generated);
  if (existingGenerated !== undefined) {
    const generatedObj: Record<string, unknown> = {
      ...(extra.generated as Record<string, unknown>),
      by: existingGenerated.by,
    };
    const at = existingGenerated.at ?? concept.timestamp;
    if (at !== undefined) generatedObj.at = at;
    extra.generated = generatedObj;
  } else if (concept.timestamp !== undefined) {
    extra.generated = {
      by: concept.author ?? "process:loredesk",
      at: concept.timestamp,
    };
  }

  // OKF v0.2 §5.2 & §11 MUST rule: emit `verified` in canonical list form.
  if (isPlainObject(extra.verified)) {
    const normalizedVerified = normalizeOkfVerified(extra.verified);
    if (normalizedVerified !== undefined) {
      extra.verified = normalizedVerified;
    }
  }

  const doc: ConceptDocument & { type: string } = {
    type: concept.type,
    tags: [...concept.tags],
    extra,
    loredesk,
    body: concept.body,
  };
  if (concept.title !== undefined) doc.title = concept.title;
  if (concept.description !== undefined) doc.description = concept.description;
  if (concept.resource !== undefined) doc.resource = concept.resource;
  if (concept.task !== undefined) doc.task = taskToFrontmatter(concept.task);
  if (concept.project !== undefined) doc.project = projectToFrontmatter(concept.project);
  return doc;
}
