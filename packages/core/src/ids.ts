import { LoredeskError } from "./errors.js";

const CONCEPT_ID = /^[a-z0-9][a-z0-9-_]*(\/[a-z0-9][a-z0-9-_]*)*$/;
const SLUG = /^[a-z0-9][a-z0-9-_]*$/;
const CHANGE_ID = /^c-(\d+)$/;

export const MAX_CONCEPT_ID_LENGTH = 200;
/** OKF reserves index.md and log.md, so no segment may use these names. */
export const RESERVED_SEGMENTS: readonly string[] = ["index", "log"];

/** Throws INVALID_ID or RESERVED_ID. The one place concept ids are validated. */
export function validateConceptId(id: string): void {
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_CONCEPT_ID_LENGTH) {
    throw new LoredeskError(
      "INVALID_ID",
      `Concept id must be 1-${MAX_CONCEPT_ID_LENGTH} characters`,
      { id },
    );
  }
  if (!CONCEPT_ID.test(id)) {
    throw new LoredeskError(
      "INVALID_ID",
      "Concept id must be lowercase segments [a-z0-9-_] joined by '/', without .md",
      { id },
    );
  }
  const reserved = id.split("/").find((segment) => RESERVED_SEGMENTS.includes(segment));
  if (reserved !== undefined) {
    throw new LoredeskError("RESERVED_ID", `'${reserved}' is reserved by OKF`, { id });
  }
}

export function isValidConceptId(id: string): boolean {
  try {
    validateConceptId(id);
    return true;
  } catch {
    return false;
  }
}

export type ActorKind = "agent" | "human";

export interface ActorRef {
  id: string;
  kind: ActorKind;
  slug: string;
}

/** Actor ids are `agent:<slug>` or `human:<slug>`. Throws INVALID_ID. */
export function parseActorId(id: string): ActorRef {
  const colon = typeof id === "string" ? id.indexOf(":") : -1;
  const kind = colon > 0 ? id.slice(0, colon) : "";
  const slug = colon > 0 ? id.slice(colon + 1) : "";
  if ((kind !== "agent" && kind !== "human") || !SLUG.test(slug) || slug.length > 100) {
    throw new LoredeskError("INVALID_ID", "Actor id must be agent:<slug> or human:<slug>", {
      id,
    });
  }
  return { id, kind, slug };
}

export function formatChangeId(id: number): string {
  return `c-${id}`;
}

/** Parses `c-193` (leading zeros allowed, as in `c-0193`). Returns undefined otherwise. */
export function parseChangeId(value: string): number | undefined {
  const match = CHANGE_ID.exec(value);
  if (!match?.[1]) return undefined;
  const id = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export function validateSlug(slug: string): void {
  if (typeof slug !== "string" || !SLUG.test(slug) || slug.length > 100) {
    throw new LoredeskError("INVALID_ID", "Slug must match [a-z0-9][a-z0-9-_]*", { slug });
  }
  if (RESERVED_SEGMENTS.includes(slug)) {
    throw new LoredeskError("RESERVED_ID", `'${slug}' is reserved by OKF`, { slug });
  }
}

export function projectId(slug: string): string {
  validateSlug(slug);
  return `projects/${slug}`;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export type RandomBytes = (length: number) => Uint8Array;

export const cryptoRandomBytes: RandomBytes = (length) =>
  crypto.getRandomValues(new Uint8Array(length));

/** `tasks/t-<6 chars base32>`, lowercase so it is a valid concept id. */
export function generateTaskId(random: RandomBytes = cryptoRandomBytes): string {
  const bytes = random(6);
  let suffix = "";
  for (let i = 0; i < 6; i++) suffix += BASE32[(bytes[i] ?? 0) % 32];
  return `tasks/t-${suffix}`;
}

/** True when a concept id falls inside the reserved `tasks/` namespace (`tasks` or `tasks/...`). */
export function isTasksNamespaceId(id: string): boolean {
  return id === "tasks" || id.startsWith("tasks/");
}

const EXPLICIT_TASK_ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9-_]*$/;

/**
 * Validates and normalizes an optional explicit task id (e.g. `E02-S04`, `tasks/E02-S04`,
 * `plan/e02-s04`) into canonical `tasks/<lowercase-path>` concept-id format.
 * Throws `INVALID_ID` or `RESERVED_ID`.
 */
export function normalizeExplicitTaskId(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new LoredeskError("INVALID_ID", "Explicit task id must be a non-empty string", {
      id: raw,
    });
  }
  if (
    raw.includes("\0") ||
    raw.includes("\\") ||
    /\s/.test(raw) ||
    raw.startsWith("/") ||
    raw.endsWith("/") ||
    /\.md$/i.test(raw)
  ) {
    throw new LoredeskError(
      "INVALID_ID",
      "Explicit task id must use ASCII [A-Za-z0-9-_] segments joined by '/', without whitespace or .md",
      { id: raw },
    );
  }
  const segments = raw.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      !EXPLICIT_TASK_ID_SEGMENT.test(segment)
    ) {
      throw new LoredeskError(
        "INVALID_ID",
        "Explicit task id must use ASCII [A-Za-z0-9-_] segments starting with [A-Za-z0-9] joined by '/'",
        { id: raw },
      );
    }
  }
  const lower = raw.toLowerCase();
  if (lower === "tasks") {
    throw new LoredeskError("INVALID_ID", "Explicit task id cannot be bare 'tasks'", {
      id: raw,
    });
  }
  const normalized = lower.startsWith("tasks/") ? lower : `tasks/${lower}`;
  validateConceptId(normalized);
  return normalized;
}
