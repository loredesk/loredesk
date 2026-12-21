import { createHash } from "node:crypto";
import { deflateRawSync, gunzipSync, gzipSync, inflateRawSync } from "node:zlib";
import { diffChars, diffLines } from "diff";
import type { ConceptStatus } from "../frontmatter.js";
import type { Storage } from "../storage/types.js";
import {
  canonicalProject,
  canonicalTask,
  type ProjectState,
  type TaskState,
} from "../tasks/types.js";
import type { ConceptState } from "./types.js";

/** A full body is stored on every SNAPSHOT_EVERY-th version; deltas in between. */
export const SNAPSHOT_EVERY = 10;
/** Middle sections larger than this are replaced wholesale instead of char-diffed. */
const MAX_CHAR_DIFF = 2000;

export type ConceptMeta = Omit<ConceptState, "body">;

/** Fixed key order and no undefined values, so equal states serialise identically. */
export function canonicalState(state: ConceptState): ConceptState {
  const out: ConceptState = {
    type: state.type,
    tags: [...state.tags],
    extra: state.extra,
    status: state.status,
    body: state.body,
  };
  if (state.title !== undefined) out.title = state.title;
  if (state.description !== undefined) out.description = state.description;
  if (state.resource !== undefined) out.resource = state.resource;
  if (state.timestamp !== undefined) out.timestamp = state.timestamp;
  if (state.project !== undefined) out.project = canonicalProject(state.project);
  if (state.task !== undefined) out.task = canonicalTask(state.task);
  return out;
}

export function sameState(a: ConceptState, b: ConceptState): boolean {
  return JSON.stringify(canonicalState(a)) === JSON.stringify(canonicalState(b));
}

/** Compact frontmatter JSON: defaults (no tags, no extra, published) are left out. */
export function encodeMeta(state: ConceptMeta): string {
  const out: Record<string, unknown> = { type: state.type };
  if (state.title !== undefined) out.title = state.title;
  if (state.description !== undefined) out.description = state.description;
  if (state.resource !== undefined) out.resource = state.resource;
  if (state.timestamp !== undefined) out.timestamp = state.timestamp;
  if (state.tags.length > 0) out.tags = state.tags;
  if (Object.keys(state.extra).length > 0) out.extra = state.extra;
  if (state.status !== "published") out.status = state.status;
  if (state.project !== undefined) out.project = canonicalProject(state.project);
  if (state.task !== undefined) out.task = canonicalTask(state.task);
  return JSON.stringify(out);
}

export function decodeMeta(json: string): ConceptMeta & { body?: string } {
  const raw = JSON.parse(json) as Record<string, unknown>;
  const meta: ConceptMeta & { body?: string } = {
    type: raw.type as string,
    tags: (raw.tags as string[] | undefined) ?? [],
    extra: (raw.extra as Record<string, unknown> | undefined) ?? {},
    status: (raw.status as ConceptStatus | undefined) ?? "published",
  };
  for (const key of ["title", "description", "resource", "timestamp", "body"] as const) {
    if (typeof raw[key] === "string") meta[key] = raw[key];
  }
  if (raw.project !== undefined) meta.project = raw.project as ProjectState;
  if (raw.task !== undefined) meta.task = raw.task as TaskState;
  return meta;
}

/** Edit script: n > 0 copies n chars, n < 0 skips n chars, a string is inserted. */
export type EditOp = number | string;

export function computeEdit(from: string, to: string): EditOp[] {
  const max = Math.min(from.length, to.length);
  let prefix = 0;
  while (prefix < max && from.charCodeAt(prefix) === to.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < max - prefix &&
    from.charCodeAt(from.length - 1 - suffix) === to.charCodeAt(to.length - 1 - suffix)
  ) {
    suffix++;
  }
  const oldMid = from.slice(prefix, from.length - suffix);
  const newMid = to.slice(prefix, to.length - suffix);
  const ops: EditOp[] = [];
  if (prefix > 0) ops.push(prefix);
  if (
    oldMid.length > 0 &&
    newMid.length > 0 &&
    oldMid.length <= MAX_CHAR_DIFF &&
    newMid.length <= MAX_CHAR_DIFF
  ) {
    for (const part of diffChars(oldMid, newMid)) {
      if (part.added) ops.push(part.value);
      else if (part.removed) ops.push(-part.value.length);
      else ops.push(part.value.length);
    }
  } else {
    if (oldMid.length > 0) ops.push(-oldMid.length);
    if (newMid.length > 0) ops.push(newMid);
  }
  if (suffix > 0) ops.push(suffix);
  return ops;
}

export function applyEdit(from: string, ops: readonly EditOp[]): string {
  let out = "";
  let pos = 0;
  for (const op of ops) {
    if (typeof op === "string") out += op;
    else if (op > 0) {
      out += from.slice(pos, pos + op);
      pos += op;
    } else pos -= op;
  }
  return out;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Computes the content-addressed blob hash and gzip payload for a concept body. */
export function hashAndCompressBody(body: string): { hash: string; data: Buffer } {
  return {
    hash: sha256(body),
    data: gzipSync(Buffer.from(body, "utf8")),
  };
}

/**
 * Appends one revision. `null` is a tombstone: deletes are revisions too.
 * previousBody is the body of the immediately preceding revision, undefined when
 * there is none (create, or re-create after a tombstone).
 */
export async function appendRevision(
  tx: Storage,
  conceptId: string,
  version: number,
  changeId: number,
  state: ConceptState | null,
  previousBody: string | undefined,
  contentAuthor: string | null = null,
): Promise<void> {
  const insert = (snapshot: string | null, hash: string | null, delta: Uint8Array | null) =>
    tx.run(
      `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta, content_author)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [conceptId, version, changeId, snapshot, hash, delta, contentAuthor],
    );
  if (state === null) {
    await insert(null, null, null);
    return;
  }
  const meta = encodeMeta(state);
  const { hash, data } = hashAndCompressBody(state.body);
  const known = await tx.get("SELECT 1 AS x FROM blobs WHERE hash = ?", [hash]);
  // A body seen before costs nothing to reference, so it is always stored in full.
  if (known || previousBody === undefined || version % SNAPSHOT_EVERY === 1) {
    if (!known) {
      await tx.run("INSERT INTO blobs (hash, data) VALUES (?, ?)", [hash, data]);
    }
    await insert(meta, hash, null);
    return;
  }
  const delta = deflateRawSync(Buffer.from(JSON.stringify(computeEdit(previousBody, state.body))));
  await insert(meta, null, delta);
}

export interface RevisionBodyRow {
  version: number;
  snapshot: string | null;
  body_hash: string | null;
  body_delta: Uint8Array | null;
}

async function applyRevisionBodyStep(
  db: Storage,
  conceptId: string,
  row: RevisionBodyRow,
  previousBody: string,
  blobCache?: Map<string, string>,
): Promise<string> {
  if (row.snapshot === null) return previousBody;
  if (row.body_hash !== null) {
    const cached = blobCache?.get(row.body_hash);
    if (cached !== undefined) return cached;
    const blob = await db.get<{ data: Uint8Array }>("SELECT data FROM blobs WHERE hash = ?", [
      row.body_hash,
    ]);
    if (!blob) throw new Error(`Missing blob ${row.body_hash} for ${conceptId}@${row.version}`);
    const body = gunzipSync(blob.data).toString("utf8");
    blobCache?.set(row.body_hash, body);
    return body;
  }
  if (row.body_delta !== null) {
    const ops = JSON.parse(inflateRawSync(row.body_delta).toString("utf8")) as EditOp[];
    return applyEdit(previousBody, ops);
  }
  return decodeMeta(row.snapshot).body ?? "";
}

/**
 * Reconstructs the body for every non-tombstone revision in `rows` (which must be
 * ordered by `version ASC` for `conceptId`) in a single forward pass.
 */
export async function reconstructRevisionBodies(
  db: Storage,
  conceptId: string,
  rows: readonly RevisionBodyRow[],
): Promise<Map<number, string>> {
  const blobCache = new Map<string, string>();
  const bodies = new Map<number, string>();
  let body = "";
  for (const row of rows) {
    if (row.snapshot === null) {
      continue;
    }
    body = await applyRevisionBodyStep(db, conceptId, row, body, blobCache);
    bodies.set(row.version, body);
  }
  return bodies;
}

/**
 * Computes a deterministic digest of a reconstructed revision state (`null` for tombstones),
 * allowing revision states to be compared without keeping every historical body in memory.
 */
export function revisionStateKey(state: ConceptState | null): string | null {
  if (state === null) return null;
  return sha256(JSON.stringify(canonicalState(state)));
}

/**
 * Reconstructs canonical state keys for all revisions of a single concept up to `maxVersion`
 * in one forward pass, decoding each revision at most once.
 */
export async function loadRevisionStateKeysUpTo(
  db: Storage,
  conceptId: string,
  maxVersion: number,
): Promise<Map<number, string | null>> {
  const rows = await db.all<RevisionBodyRow>(
    `SELECT version, snapshot, body_hash, body_delta FROM concept_revisions
     WHERE concept_id = ? AND version <= ?
     ORDER BY version ASC`,
    [conceptId, maxVersion],
  );
  const blobCache = new Map<string, string>();
  const keys = new Map<number, string | null>();
  let body = "";
  for (const row of rows) {
    if (row.snapshot === null) {
      keys.set(row.version, null);
      continue;
    }
    body = await applyRevisionBodyStep(db, conceptId, row, body, blobCache);
    const { body: _legacyBody, ...meta } = decodeMeta(row.snapshot);
    keys.set(row.version, revisionStateKey({ ...meta, body }));
  }
  return keys;
}

/**
 * Computes added and deleted body line counts between two revision bodies.
 * For an initial revision (`prevBody === undefined`), counts `nextBody` lines as additions.
 * For a tombstone (`nextBody === undefined`), counts `prevBody` lines as deletions.
 */
export function countBodyLineDiff(
  prevBody: string | undefined,
  nextBody: string | undefined,
): { additions: number; deletions: number } {
  const normalize = (value: string | undefined): string => {
    if (!value) return "";
    return value.endsWith("\n") ? value : `${value}\n`;
  };
  const from = normalize(prevBody);
  const to = normalize(nextBody);
  if (from === to) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  for (const part of diffLines(from, to)) {
    const lines =
      part.count ?? (part.value === "" ? 0 : part.value.replace(/\n$/, "").split("\n").length);
    if (part.added) additions += lines;
    else if (part.removed) deletions += lines;
  }
  return { additions, deletions };
}

/** Extracts an optional non-empty `verified_by` string from decoded revision frontmatter metadata. */
export function extractVerifiedBy(meta: Pick<ConceptMeta, "extra">): string | undefined {
  const raw = meta.extra?.verified_by;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed !== "" ? trimmed : undefined;
}

/** Reconstructs a revision. undefined: no such revision; null: tombstone. */
export async function loadRevisionState(
  db: Storage,
  conceptId: string,
  version: number,
): Promise<ConceptState | null | undefined> {
  // From the nearest full revision (blob, or a legacy snapshot with body) up to version.
  const rows = await db.all<RevisionBodyRow>(
    `SELECT version, snapshot, body_hash, body_delta FROM concept_revisions
     WHERE concept_id = ? AND version <= ? AND version >= COALESCE((
       SELECT MAX(version) FROM concept_revisions
       WHERE concept_id = ? AND version <= ?
         AND (body_hash IS NOT NULL OR (body_delta IS NULL AND snapshot IS NOT NULL))
     ), 1)
     ORDER BY version`,
    [conceptId, version, conceptId, version],
  );
  const last = rows.at(-1);
  if (!last || last.version !== version) return undefined;
  if (last.snapshot === null) return null;

  let body = "";
  for (const row of rows) {
    body = await applyRevisionBodyStep(db, conceptId, row, body);
  }
  const { body: _legacyBody, ...meta } = decodeMeta(last.snapshot);
  return { ...meta, body };
}

/** Latest revision of a concept at or before a change, or undefined if none. */
export async function revisionAtChange(
  db: Storage,
  conceptId: string,
  changeId: number,
): Promise<{ version: number; change_id: number } | undefined> {
  return db.get<{ version: number; change_id: number }>(
    `SELECT version, change_id FROM concept_revisions
     WHERE concept_id = ? AND change_id <= ? ORDER BY version DESC LIMIT 1`,
    [conceptId, changeId],
  );
}
