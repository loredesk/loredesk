import { createHash } from "node:crypto";
import {
  type AclView,
  canReadConceptState,
  canReadTask,
  hasReadRestrictions,
} from "../acl/index.js";
import type { Clock } from "../clock.js";
import { decodeMeta } from "../concepts/revisions.js";
import { ensureActor } from "../concepts/structured.js";
import { isLoredeskError, LoredeskError } from "../errors.js";
import { parseActorId } from "../ids.js";
import { likeInsensitive, sumInt, utf8ByteLength } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";

export const SCRATCH_SCOPES = ["agent", "task"] as const;
export type ScratchScope = (typeof SCRATCH_SCOPES)[number];

export const SCRATCH_OPS = ["get", "set", "list", "delete"] as const;
export type ScratchOp = (typeof SCRATCH_OPS)[number];

/** Default TTL for agent-scoped scratch entries: 7 days. */
export const DEFAULT_SCRATCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Default byte quota per actor across all scopes: 1 MiB. */
export const DEFAULT_SCRATCH_MAX_BYTES = 1024 * 1024;
/** Default key count quota per actor across all scopes. */
export const DEFAULT_SCRATCH_MAX_KEYS = 500;
/** Maximum length of a scratch key. */
export const MAX_SCRATCH_KEY_LENGTH = 200;
/** Default interval for periodic expiry sweeps: 5 minutes. */
export const DEFAULT_SCRATCH_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export interface ScratchInput {
  op: ScratchOp;
  /** Required for get, set and delete. */
  key?: string;
  /** JSON-serialisable value, required for set. */
  value?: unknown;
  /** Duration string such as "2d", "12h", "30m". Agent scope only. */
  ttl?: string;
  /** Task concept id; switches to task scope. */
  task?: string;
}

export interface ScratchKeySummary {
  key: string;
  updated_at: string;
  expires_at?: string;
}

export interface ScratchUsage {
  bytes: number;
  keys: number;
  max_bytes: number;
  max_keys: number;
}

export interface ScratchResult {
  key?: string;
  value?: unknown;
  expires_at?: string;
  keys?: ScratchKeySummary[];
  usage: ScratchUsage;
}

export interface ScratchServiceOptions {
  storage: Storage;
  clock: Clock;
  maxBytes?: number;
  maxKeys?: number;
  defaultTtlMs?: number;
}

export interface ScratchSweepOptions {
  intervalMs?: number;
  onError?: (error: unknown) => void;
}

const TTL_UNITS: Record<string, number> = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};
const TTL_FULL = /^(\d+(?:s|m|h|d|w))+$/;
const TTL_PART = /(\d+)(s|m|h|d|w)/g;
const UTF8_ENCODER = new TextEncoder();

function utf8Bytes(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

/** Parses a duration string like "2d", "12h", "30m", "1d12h" into milliseconds. */
export function parseTtl(ttl: string): number {
  if (typeof ttl !== "string" || !TTL_FULL.test(ttl)) {
    throw new LoredeskError("INVALID_ARGUMENT", `Invalid scratch ttl: '${String(ttl)}'`, { ttl });
  }
  let total = 0;
  for (const match of ttl.matchAll(TTL_PART)) {
    const amount = Number.parseInt(match[1] ?? "0", 10);
    const unit = match[2] ?? "";
    const factor = TTL_UNITS[unit];
    if (!Number.isSafeInteger(amount) || factor === undefined) {
      throw new LoredeskError("INVALID_ARGUMENT", `Invalid scratch ttl: '${ttl}'`, { ttl });
    }
    total += amount * factor;
    if (!Number.isSafeInteger(total)) {
      throw new LoredeskError("INVALID_ARGUMENT", `Scratch ttl is too large: '${ttl}'`, { ttl });
    }
  }
  if (total <= 0) {
    throw new LoredeskError("INVALID_ARGUMENT", `Scratch ttl must be positive: '${ttl}'`, { ttl });
  }
  return total;
}

/** Validates a scratch key. Throws INVALID_ID when missing, empty or too long. */
export function validateScratchKey(key: unknown): string {
  if (
    typeof key !== "string" ||
    key.length === 0 ||
    key.length > MAX_SCRATCH_KEY_LENGTH ||
    key.includes("\0")
  ) {
    throw new LoredeskError(
      "INVALID_ID",
      `Scratch key must be a non-empty string of at most ${MAX_SCRATCH_KEY_LENGTH} characters`,
      { key },
    );
  }
  return key;
}

interface EstimateState {
  bytes: number;
  readonly limit: number;
  readonly ancestors: Set<object>;
}

class ScratchEstimateAbort extends Error {}

function isObjectLike(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

/** JSON.stringify string length in UTF-8 bytes, including the surrounding quotes. */
function jsonStringBytes(value: string, state: EstimateState): void {
  let bytes = 2;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 6; // lone leading surrogate is escaped as \uXXXX
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6; // lone trailing surrogate is escaped as \uXXXX
    } else {
      bytes += 3;
    }
    if (state.bytes + bytes > state.limit) {
      state.bytes += bytes;
      return;
    }
  }
  state.bytes += bytes;
}

function addBytes(state: EstimateState, bytes: number): void {
  state.bytes += bytes;
}

function checkLimit(state: EstimateState): void {
  if (state.bytes > state.limit) throw new ScratchEstimateAbort();
}

/**
 * Computes the exact UTF-8 byte length of `JSON.stringify(value)` without building the string,
 * aborting as soon as the running total exceeds `state.limit`. Uses an explicit stack so deeply
 * nested values cannot overflow the call stack. Throws whatever `JSON.stringify` would throw
 * (circular structures, BigInt) as INVALID_ARGUMENT, matching serializeValue.
 */
function estimateJsonBytes(root: unknown, limit: number): number {
  const state: EstimateState = { bytes: 0, limit, ancestors: new Set<object>() };

  type Task =
    | {
        kind: "value";
        value: unknown;
        holder: Record<string, unknown> | unknown[] | null;
        key: string;
      }
    | { kind: "leave"; holder: object }
    | { kind: "array"; array: unknown[]; index: number }
    | {
        kind: "object";
        object: Record<string, unknown>;
        keys: string[];
        index: number;
        wrote: boolean;
      };

  const stack: Task[] = [{ kind: "value", value: root, holder: null, key: "" }];
  try {
    while (stack.length > 0) {
      const task = stack.pop() as Task;
      if (task.kind === "leave") {
        state.ancestors.delete(task.holder);
        continue;
      }
      if (task.kind === "array") {
        if (task.index >= task.array.length) {
          addBytes(state, 1); // ]
          state.ancestors.delete(task.array);
          checkLimit(state);
          continue;
        }
        if (task.index > 0) addBytes(state, 1); // ,
        stack.push({ kind: "array", array: task.array, index: task.index + 1 });
        stack.push({
          kind: "value",
          value: task.array[task.index],
          holder: task.array,
          key: String(task.index),
        });
        checkLimit(state);
        continue;
      }
      if (task.kind === "object") {
        let index = task.index;
        const wrote = task.wrote;
        // Skip properties that JSON.stringify omits.
        while (index < task.keys.length) {
          const key = task.keys[index] as string;
          const child = task.object[key];
          if (child === undefined || typeof child === "function" || typeof child === "symbol") {
            index++;
            continue;
          }
          break;
        }
        if (index >= task.keys.length) {
          addBytes(state, 1); // }
          state.ancestors.delete(task.object);
          checkLimit(state);
          continue;
        }
        const key = task.keys[index] as string;
        if (wrote) addBytes(state, 1); // ,
        jsonStringBytes(key, state);
        addBytes(state, 1); // :
        checkLimit(state);
        stack.push({
          kind: "object",
          object: task.object,
          keys: task.keys,
          index: index + 1,
          wrote: true,
        });
        stack.push({ kind: "value", value: task.object[key], holder: task.object, key });
        continue;
      }

      let value = task.value;
      if (isObjectLike(value)) {
        const toJSON = (value as { toJSON?: unknown }).toJSON;
        if (typeof toJSON === "function") {
          value = (toJSON as (key: string) => unknown).call(value, task.key);
        }
      }
      if (typeof value === "bigint") {
        throw new LoredeskError("INVALID_ARGUMENT", "Scratch value must be JSON-serialisable");
      }
      if (value !== null && typeof value === "object") {
        if (value instanceof Number || value instanceof String || value instanceof Boolean) {
          value = (value as { valueOf(): unknown }).valueOf();
        }
      }

      switch (typeof value) {
        case "string":
          jsonStringBytes(value, state);
          break;
        case "number":
          addBytes(state, Number.isFinite(value) ? String(value).length : 4);
          break;
        case "boolean":
          addBytes(state, value ? 4 : 5);
          break;
        case "undefined":
        case "function":
        case "symbol":
          if (Array.isArray(task.holder)) {
            addBytes(state, 4); // null
          } else if (task.holder === null) {
            // Top-level undefined/function/symbol serializes to undefined.
            throw new LoredeskError("INVALID_ARGUMENT", "Scratch value must be JSON-serialisable");
          }
          break;
        case "object": {
          if (value === null) {
            addBytes(state, 4);
            break;
          }
          if (state.ancestors.has(value)) {
            throw new LoredeskError("INVALID_ARGUMENT", "Scratch value must be JSON-serialisable", {
              cause: "Converting circular structure to JSON",
            });
          }
          state.ancestors.add(value);
          if (Array.isArray(value)) {
            addBytes(state, 1); // [
            stack.push({ kind: "array", array: value, index: 0 });
          } else {
            addBytes(state, 1); // {
            stack.push({
              kind: "object",
              object: value as Record<string, unknown>,
              keys: Object.keys(value),
              index: 0,
              wrote: false,
            });
          }
          break;
        }
        default:
          break;
      }
      checkLimit(state);
    }
  } catch (error) {
    if (error instanceof ScratchEstimateAbort) return state.bytes;
    throw error;
  }
  return state.bytes;
}

/**
 * Rejects a scratch value whose serialized form cannot fit in the byte quota before
 * `JSON.stringify` materializes it (#032). A single value larger than `maxBytes` can never be
 * stored, so this preserves the existing SCRATCH_QUOTA outcome while bounding memory and CPU.
 */
function assertScratchValueWithinQuota(value: unknown, maxBytes: number): void {
  if (value === undefined) return; // serializeValue reports the missing value.
  let estimated: number;
  try {
    estimated = estimateJsonBytes(value, maxBytes);
  } catch (error) {
    if (isLoredeskError(error)) throw error;
    throw new LoredeskError("INVALID_ARGUMENT", "Scratch value must be JSON-serialisable", {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  if (estimated > maxBytes) {
    throw new LoredeskError(
      "SCRATCH_QUOTA",
      `Scratch byte limit exceeded (value exceeds ${maxBytes} bytes)`,
      { max_bytes: maxBytes, requested_bytes: estimated },
    );
  }
}

function serializeValue(value: unknown): string {
  if (value === undefined) {
    throw new LoredeskError("INVALID_ARGUMENT", "Scratch value is required for set");
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new LoredeskError("INVALID_ARGUMENT", "Scratch value must be JSON-serialisable", {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  if (serialized === undefined) {
    throw new LoredeskError("INVALID_ARGUMENT", "Scratch value must be JSON-serialisable");
  }
  return serialized;
}

function addMs(iso: string, ms: number): string {
  const date = new Date(Date.parse(iso) + ms);
  if (Number.isNaN(date.getTime())) {
    throw new LoredeskError("INVALID_ARGUMENT", `Scratch ttl overflowed date range: ${ms}ms`, {
      ms,
    });
  }
  return date.toISOString();
}

interface UsageRow {
  keys: number;
  bytes: number;
}

async function queryUsage(
  db: Storage,
  actor: string,
  maxBytes: number,
  maxKeys: number,
): Promise<ScratchUsage> {
  // ASSUMPTION: quota bytes count UTF-8 bytes of both key and JSON-serialised value
  // across both scopes (agent + task) for the actor.
  const rowBytes = `${utf8ByteLength(db.dialect, "key")} + ${utf8ByteLength(db.dialect, "value")}`;
  const row = await db.get<UsageRow>(
    `SELECT COUNT(*) AS keys,
            ${sumInt(db.dialect, rowBytes)} AS bytes
     FROM scratch
     WHERE actor = ?`,
    [actor],
  );
  return {
    bytes: row?.bytes ?? 0,
    keys: row?.keys ?? 0,
    max_bytes: maxBytes,
    max_keys: maxKeys,
  };
}

const SCRATCH_REF_PREFIX = "scr_v1_";
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export interface DecodedScratchRef {
  actor: string;
  scope: ScratchScope;
  task_id: string;
  key: string;
  value_hash: string;
}

export interface AgentScratchRow {
  actor: string;
  scope: ScratchScope;
  task_id: string;
  key: string;
  value: string;
  updated_at: string;
}

/** Computes a deterministic SHA-256 hex digest of a raw JSON-serialised scratch value. */
export function hashScratchValue(serializedValue: string): string {
  return createHash("sha256").update(serializedValue, "utf8").digest("hex");
}

/**
 * Returns a canonical, collision-free string key for a scratch note identity
 * `(actor, scope, task_id, key, value_hash)`.
 */
export function scratchNoteKey(
  parts: Pick<DecodedScratchRef, "actor" | "scope" | "task_id" | "key" | "value_hash">,
): string {
  return JSON.stringify([parts.actor, parts.scope, parts.task_id, parts.key, parts.value_hash]);
}

/**
 * Formats a raw JSON-serialised scratch value as readable text/Markdown for sleep
 * candidate previews and default promoted draft bodies. Plain strings are unwrapped;
 * objects and arrays are pretty-printed JSON.
 */
export function formatScratchValueText(serializedValue: string): string {
  try {
    const parsed = JSON.parse(serializedValue) as unknown;
    if (typeof parsed === "string") return parsed;
    if (parsed !== null && typeof parsed === "object") {
      return JSON.stringify(parsed, null, 2);
    }
    return String(parsed);
  } catch {
    return serializedValue;
  }
}

/**
 * Encodes a deterministic opaque reference identifying `(actor, scope, task_id, key)`
 * together with `value_hash` so any subsequent edit to the scratch value is detectable.
 */
export function encodeScratchRef(parts: DecodedScratchRef): string {
  const payload = JSON.stringify([
    parts.actor,
    parts.scope,
    parts.task_id,
    parts.key,
    parts.value_hash,
  ]);
  return `${SCRATCH_REF_PREFIX}${Buffer.from(payload, "utf8").toString("base64url")}`;
}

/**
 * Decodes an opaque scratch reference produced by `encodeScratchRef`.
 * Returns `undefined` when malformed or when the actor is not an `agent:*` actor.
 */
export function decodeScratchRef(ref: string): DecodedScratchRef | undefined {
  if (typeof ref !== "string" || !ref.startsWith(SCRATCH_REF_PREFIX)) return undefined;
  const encoded = ref.slice(SCRATCH_REF_PREFIX.length);
  if (encoded.length === 0) return undefined;
  try {
    const raw = Buffer.from(encoded, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 5) return undefined;
    const [actor, scope, taskId, key, valueHash] = parsed as unknown[];
    if (typeof actor !== "string" || !actor.startsWith("agent:")) return undefined;
    if (scope !== "agent" && scope !== "task") return undefined;
    if (typeof taskId !== "string") return undefined;
    if (scope === "agent" && taskId !== "") return undefined;
    if (scope === "task" && taskId === "") return undefined;
    if (typeof key !== "string" || key.length === 0 || key.length > MAX_SCRATCH_KEY_LENGTH) {
      return undefined;
    }
    if (typeof valueHash !== "string" || !SHA256_HEX_RE.test(valueHash)) return undefined;
    try {
      const actorRef = parseActorId(actor);
      if (actorRef.kind !== "agent") return undefined;
    } catch {
      return undefined;
    }
    return {
      actor,
      scope,
      task_id: taskId,
      key,
      value_hash: valueHash,
    };
  } catch {
    return undefined;
  }
}

/**
 * Opt-in sleep read of non-expired `agent:*` scratch rows in deterministic order.
 * Only called by sleep mode when `reads_scratch = 1`; never includes `human:*` scratch.
 */
export async function listAgentScratchForSleep(
  db: Storage,
  now: string,
): Promise<AgentScratchRow[]> {
  return db.all<AgentScratchRow>(
    `SELECT actor, scope, task_id, key, value, updated_at
     FROM scratch
     WHERE ${likeInsensitive(db.dialect, "actor", "'agent:%'")}
       AND scope IN ('agent', 'task')
       AND (expires_at IS NULL OR expires_at > ?)
     ORDER BY updated_at DESC, actor ASC, scope ASC, task_id ASC, key ASC`,
    [now],
  );
}

/**
 * Opt-in sleep lookup of one non-expired `agent:*` scratch entry.
 * Returns `undefined` when missing, expired, or not owned by an `agent:*` actor.
 */
export async function getAgentScratchEntryForSleep(
  db: Storage,
  ref: Pick<DecodedScratchRef, "actor" | "scope" | "task_id" | "key">,
  now: string,
): Promise<{ value: string; updated_at: string } | undefined> {
  if (!ref.actor.startsWith("agent:")) return undefined;
  return db.get<{ value: string; updated_at: string }>(
    `SELECT value, updated_at
     FROM scratch
     WHERE actor = ?
       AND scope = ?
       AND task_id = ?
       AND key = ?
       AND ${likeInsensitive(db.dialect, "actor", "'agent:%'")}
       AND (expires_at IS NULL OR expires_at > ?)`,
    [ref.actor, ref.scope, ref.task_id, ref.key, now],
  );
}

/** Reads an actor's non-expired task-scoped scratch as a key/value map (for task_claim). */
export async function loadTaskScratch(
  db: Storage,
  actor: string,
  taskId: string,
  now: string,
): Promise<Record<string, unknown>> {
  const rows = await db.all<{ key: string; value: string }>(
    `SELECT key, value FROM scratch
     WHERE actor = ? AND scope = 'task' AND task_id = ?
       AND (expires_at IS NULL OR expires_at > ?)
     ORDER BY key`,
    [actor, taskId, now],
  );
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    // Define as own property so keys like "__proto__" cannot mutate the prototype.
    Object.defineProperty(out, row.key, {
      value: JSON.parse(row.value) as unknown,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * Private short-term memory per actor (agent and task scopes).
 * Outside OKF and not versioned; does not write through ChangeService.
 */
export class ScratchService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #maxBytes: number;
  readonly #maxKeys: number;
  readonly #defaultTtlMs: number;

  constructor(options: ScratchServiceOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock;
    this.#maxBytes = options.maxBytes ?? DEFAULT_SCRATCH_MAX_BYTES;
    this.#maxKeys = options.maxKeys ?? DEFAULT_SCRATCH_MAX_KEYS;
    this.#defaultTtlMs = options.defaultTtlMs ?? DEFAULT_SCRATCH_TTL_MS;
  }

  /** Performs get, set, list or delete on the caller's own scratchpad. */
  async scratch(
    actor: string,
    input: ScratchInput,
    options: { acl?: AclView | null } = {},
  ): Promise<ScratchResult> {
    parseActorId(actor);
    const scope: ScratchScope = input.task !== undefined ? "task" : "agent";
    const taskId = input.task ?? "";
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;

    // Purge expired rows for this actor before opening the transaction so the
    // cleanup still persists when get/delete throws NOT_FOUND or set hits SCRATCH_QUOTA.
    await this.#storage.run(
      "DELETE FROM scratch WHERE actor = ? AND expires_at IS NOT NULL AND expires_at <= ?",
      [actor, this.#clock.now()],
    );

    return this.#storage.transaction(async (tx) => {
      const now = this.#clock.now();
      await tx.run(
        "DELETE FROM scratch WHERE actor = ? AND expires_at IS NOT NULL AND expires_at <= ?",
        [actor, now],
      );

      // In task scope under ACL, a hidden task behaves identically to a nonexistent task.
      let taskHidden = false;
      if (scope === "task" && acl !== null) {
        if (!acl.canRead(taskId)) {
          taskHidden = true;
        } else {
          const taskRow = await tx.get<{ project_id: string | null }>(
            "SELECT project_id FROM tasks WHERE concept_id = ?",
            [taskId],
          );
          if (taskRow !== undefined) {
            if (!canReadTask(acl, taskId, taskRow.project_id)) {
              taskHidden = true;
            }
          } else {
            const rev = await tx.get<{ snapshot: string }>(
              `SELECT snapshot FROM concept_revisions
               WHERE concept_id = ? AND snapshot IS NOT NULL
               ORDER BY version DESC LIMIT 1`,
              [taskId],
            );
            if (rev !== undefined && !canReadConceptState(acl, taskId, decodeMeta(rev.snapshot))) {
              taskHidden = true;
            }
          }
        }
      }

      switch (input.op) {
        case "get": {
          const key = validateScratchKey(input.key);
          if (taskHidden) {
            throw new LoredeskError("NOT_FOUND", `Scratch key '${key}' not found`, {
              key,
              scope,
              ...(input.task !== undefined ? { task: input.task } : {}),
            });
          }
          const row = await tx.get<{ key: string; value: string; expires_at: string | null }>(
            `SELECT key, value, expires_at FROM scratch
             WHERE actor = ? AND scope = ? AND task_id = ? AND key = ?`,
            [actor, scope, taskId, key],
          );
          if (!row) {
            throw new LoredeskError("NOT_FOUND", `Scratch key '${key}' not found`, {
              key,
              scope,
              ...(input.task !== undefined ? { task: input.task } : {}),
            });
          }
          const usage = await queryUsage(tx, actor, this.#maxBytes, this.#maxKeys);
          const result: ScratchResult = {
            key: row.key,
            value: JSON.parse(row.value) as unknown,
            usage,
          };
          if (row.expires_at !== null) result.expires_at = row.expires_at;
          return result;
        }

        case "set": {
          const key = validateScratchKey(input.key);
          assertScratchValueWithinQuota(input.value, this.#maxBytes);
          const serialized = serializeValue(input.value);
          if (scope === "task") {
            if (input.ttl !== undefined) {
              throw new LoredeskError("INVALID_ARGUMENT", "ttl is only supported in agent scope", {
                task: taskId,
                ttl: input.ttl,
              });
            }
            if (taskHidden) {
              throw new LoredeskError("NOT_FOUND", `Task ${taskId} does not exist`, { id: taskId });
            }
            const exists = await tx.get<{ ok: number }>(
              "SELECT 1 AS ok FROM tasks WHERE concept_id = ?",
              [taskId],
            );
            if (!exists) {
              throw new LoredeskError("NOT_FOUND", `Task ${taskId} does not exist`, { id: taskId });
            }
          }

          const expiresAt =
            scope === "agent"
              ? addMs(now, input.ttl !== undefined ? parseTtl(input.ttl) : this.#defaultTtlMs)
              : null;

          const current = await queryUsage(tx, actor, this.#maxBytes, this.#maxKeys);
          const existing = await tx.get<{ bytes: number }>(
            `SELECT ${utf8ByteLength(tx.dialect, "key")} + ${utf8ByteLength(tx.dialect, "value")} AS bytes
             FROM scratch
             WHERE actor = ? AND scope = ? AND task_id = ? AND key = ?`,
            [actor, scope, taskId, key],
          );
          const newRowBytes = utf8Bytes(key) + utf8Bytes(serialized);
          const nextKeys = existing ? current.keys : current.keys + 1;
          const nextBytes = current.bytes - (existing?.bytes ?? 0) + newRowBytes;

          if (nextKeys > this.#maxKeys) {
            throw new LoredeskError(
              "SCRATCH_QUOTA",
              `Scratch key limit exceeded (${nextKeys} > ${this.#maxKeys})`,
              {
                keys: current.keys,
                max_keys: this.#maxKeys,
                bytes: current.bytes,
                max_bytes: this.#maxBytes,
              },
            );
          }
          if (nextBytes > this.#maxBytes) {
            throw new LoredeskError(
              "SCRATCH_QUOTA",
              `Scratch byte limit exceeded (${nextBytes} > ${this.#maxBytes})`,
              {
                keys: current.keys,
                max_keys: this.#maxKeys,
                bytes: current.bytes,
                max_bytes: this.#maxBytes,
                requested_bytes: nextBytes,
              },
            );
          }

          await ensureActor(tx, actor, now);
          await tx.run(
            `INSERT INTO scratch (actor, scope, task_id, key, value, expires_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (actor, scope, task_id, key) DO UPDATE SET
               value = excluded.value,
               expires_at = excluded.expires_at,
               updated_at = excluded.updated_at`,
            [actor, scope, taskId, key, serialized, expiresAt, now],
          );

          const result: ScratchResult = {
            key,
            value: JSON.parse(serialized) as unknown,
            usage: {
              bytes: nextBytes,
              keys: nextKeys,
              max_bytes: this.#maxBytes,
              max_keys: this.#maxKeys,
            },
          };
          if (expiresAt !== null) result.expires_at = expiresAt;
          return result;
        }

        case "list": {
          // ASSUMPTION: list on a deleted/unknown task returns an empty key list
          // (or any remaining keys so an actor can always inspect and free quota).
          if (taskHidden) {
            const usage = await queryUsage(tx, actor, this.#maxBytes, this.#maxKeys);
            return { keys: [], usage };
          }
          const rows = await tx.all<{
            key: string;
            updated_at: string;
            expires_at: string | null;
          }>(
            `SELECT key, updated_at, expires_at FROM scratch
             WHERE actor = ? AND scope = ? AND task_id = ?
             ORDER BY key`,
            [actor, scope, taskId],
          );
          const keys: ScratchKeySummary[] = rows.map((row) => {
            const summary: ScratchKeySummary = { key: row.key, updated_at: row.updated_at };
            if (row.expires_at !== null) summary.expires_at = row.expires_at;
            return summary;
          });
          const usage = await queryUsage(tx, actor, this.#maxBytes, this.#maxKeys);
          return { keys, usage };
        }

        case "delete": {
          const key = validateScratchKey(input.key);
          if (taskHidden) {
            throw new LoredeskError("NOT_FOUND", `Scratch key '${key}' not found`, {
              key,
              scope,
              ...(input.task !== undefined ? { task: input.task } : {}),
            });
          }
          const res = await tx.run(
            `DELETE FROM scratch
             WHERE actor = ? AND scope = ? AND task_id = ? AND key = ?`,
            [actor, scope, taskId, key],
          );
          if (res.changes === 0) {
            throw new LoredeskError("NOT_FOUND", `Scratch key '${key}' not found`, {
              key,
              scope,
              ...(input.task !== undefined ? { task: input.task } : {}),
            });
          }
          const usage = await queryUsage(tx, actor, this.#maxBytes, this.#maxKeys);
          return { key, usage };
        }
      }
    });
  }

  /** Deletes all expired scratch rows across all actors. Returns the count removed. */
  async sweep(): Promise<number> {
    const res = await this.#storage.run(
      "DELETE FROM scratch WHERE expires_at IS NOT NULL AND expires_at <= ?",
      [this.#clock.now()],
    );
    return res.changes;
  }

  /**
   * Runs `sweep()` periodically on an unreffed interval. Returns a stop function.
   * Overlapping sweeps are skipped while an earlier sweep is still in flight.
   */
  startSweep(options: ScratchSweepOptions = {}): () => void {
    const intervalMs = Math.max(
      1,
      Math.trunc(options.intervalMs ?? DEFAULT_SCRATCH_SWEEP_INTERVAL_MS),
    );
    let running = false;
    let stopped = false;
    const timer = setInterval(() => {
      if (running || stopped) return;
      running = true;
      void this.sweep()
        .catch((error) => {
          if (!stopped) options.onError?.(error);
        })
        .finally(() => {
          running = false;
        });
    }, intervalMs);
    timer.unref?.();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }
}
