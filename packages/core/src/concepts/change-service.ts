import { createTwoFilesPatch } from "diff";
import {
  type AclBodyRedactor,
  type AclView,
  type AclVisibility,
  canReadConceptState,
  canReadSectionPath,
  canWriteSectionPath,
  classifyChangesForAcl,
  createEventAclContext,
  createHistoricalAclVisibility,
  effectiveConceptStateAccess,
  effectiveLiveConceptAccess,
  hasReadOnlyAndHiddenRules,
  hasReadRestrictions,
  hasWriteRestrictions,
  loadAclBodyRedaction,
  loadCurrentAclBodyRedactor,
  loadCurrentAclVisibility,
  loadHistoricalAclBodyRedactor,
  minAclAccess,
  summarizeVisibleConcepts,
} from "../acl/index.js";
import type { Clock } from "../clock.js";
import type {
  ChangeSummary,
  ConceptListItem,
  ConceptSort,
  EventItem,
  ListChangesQuery,
  ListConceptsQuery,
  ListEventsQuery,
  PaginatedConceptListOutput,
  RestListConceptsQuery,
} from "../contracts/rest.js";
import { LoredeskError } from "../errors.js";
import type { ConceptStatus } from "../frontmatter.js";
import {
  formatChangeId,
  isTasksNamespaceId,
  parseActorId,
  parseChangeId,
  validateConceptId,
} from "../ids.js";
import { type ExtractedLink, extractLinks, extractLinksWithUrls } from "../links.js";
import { indexConcept } from "../search/fts-index.js";
import { linksOrderColumn } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import { expireExpiredLeases } from "../tasks/lifecycle.js";
import { clearTaskTimeMarkers } from "../tasks/reminder-markers.js";
import { isFinished } from "../tasks/state.js";
import type { TaskFields, TaskStateName } from "../tasks/types.js";
import {
  conceptAt,
  conceptsAt,
  type HistoricalConcept,
  readAuthorOfRevision,
  resolveAsOf,
} from "./asof.js";
import {
  appendRevision,
  countBodyLineDiff,
  decodeMeta,
  extractVerifiedBy,
  loadRevisionState,
  reconstructRevisionBodies,
  sameState,
} from "./revisions.js";
import {
  computeTaskRollup,
  currentTaskFields,
  ensureActor,
  type Lease,
  leaseLive,
  loadDependents,
  loadStructured,
  type ReadyTransition,
  refreshTaskReady,
  setLease,
  syncProject,
  syncTask,
  type TaskRow,
} from "./structured.js";
import type {
  Concept,
  ConceptState,
  DeleteInput,
  DeleteResult,
  DiffResult,
  FieldChange,
  HistoryEntry,
  ReadInput,
  ReadResult,
  RevertResult,
  TagResult,
  WriteBatchOptions,
  WriteBatchResult,
  WriteInput,
  WriteResult,
} from "./types.js";

export type ChangeKind = "write" | "import" | "revert" | "sleep" | "task";

/** Post-commit listener invoked for each event persisted by a committed ChangeService transaction. */
export type EventListener = (event: EventItem) => void;

/** Policy controlling whether agents may publish concepts directly or must write drafts. */
export type AgentWriteMode = "draft" | "published";

export interface ConceptRow {
  id: string;
  type: string;
  title: string | null;
  description: string | null;
  resource: string | null;
  tags: string;
  timestamp: string | null;
  extra: string;
  body: string;
  status: ConceptStatus;
  author: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface ChangeContext {
  id: number;
  /** null for system changes such as lease expiry. */
  actor: string | null;
  at: string;
  /** Change kind recorded in `changes.kind` (`write`, `import`, `revert`, `sleep`, `task`). */
  kind: ChangeKind;
}

export interface CurrentConcept {
  row: ConceptRow;
  state: ConceptState;
}

export interface PutOptions {
  /** Task lease: undefined keeps it, null clears it. */
  lease?: Lease | null;
  /**
   * Original content author recorded on `concept_revisions.content_author`.
   * Defaults to `change.actor`; reverts pass the content author of the restored revision
   * so human protection follows content authorship rather than the reverter.
   */
  contentAuthor?: string | null;
}

/** Unit of work handed to domain services (tasks, projects) by ChangeService.transact. */
export interface ChangeScope {
  readonly tx: Storage;
  readonly actor: string | null;
  readonly now: string;
  load(id: string): Promise<CurrentConcept | undefined>;
  /** Writes a concept state (null = tombstone); the change opens on the first put. */
  put(id: string, next: ConceptState | null, options?: PutOptions): Promise<number>;
  setLease(id: string, lease: Lease | null): Promise<void>;
  /**
   * Sets or clears (when blank) a folder description in `sections` within this transaction.
   * Opens the change if none is open yet and the stored value actually changed.
   * Returns true when the stored description changed.
   */
  setSectionDescription(path: string, description: string): Promise<boolean>;
  /**
   * Sets `weight` and optional `kind` on existing `links` rows for `(src, dst)` within
   * this transaction, recording before/after values in `change_meta` for atomic revert.
   * Returns false when no matching link row exists.
   */
  setLinkMetadata(src: string, dst: string, weight: number, kind: string | null): Promise<boolean>;
  /**
   * Sets `concept_stats.salience` for an existing concept within this transaction,
   * recording before/after values in `change_meta` for atomic revert.
   * Returns false when the concept does not exist.
   */
  setSalience(conceptId: string, salience: number): Promise<boolean>;
  /**
   * Resets `concept_stats.reads_since_sleep = 0` inside this transaction and, once
   * committed, clears buffered pre-commit `reads_since_sleep` deltas while preserving
   * total `reads` and `last_read_at`.
   */
  resetReadsSinceSleep(): Promise<void>;
  event(kind: string, conceptId: string | null, payload: Record<string, unknown>): Promise<void>;
  read(input: ReadInput, options?: { acl?: AclView | null }): Promise<ReadResult>;
  /** The formatted change id (`c-<n>`) opened so far, if any. */
  change(): string | undefined;
  /** The numeric change id opened so far, if any. */
  changeId(): number | undefined;
}

const TAG_NAME = /^[a-z0-9][a-z0-9._-]*$/;
export const DEFAULT_LINK_WEIGHT = 0.5;
export const DEFAULT_CONCEPT_SALIENCE = 0.5;
export const DEFAULT_READ_STATS_FLUSH_MS = 1000;
const READ_STATS_BATCH_SIZE = 200;

interface PendingReadStat {
  reads: number;
  readsSinceSleep: number;
  lastReadAt: string;
}

const changeServicesByStorage = new WeakMap<Storage, Set<ChangeService>>();

function registerChangeServiceForStorage(storage: Storage, service: ChangeService): void {
  let set = changeServicesByStorage.get(storage);
  if (!set) {
    set = new Set();
    changeServicesByStorage.set(storage, set);
  }
  set.add(service);
}

function unregisterChangeServiceForStorage(storage: Storage, service: ChangeService): void {
  const set = changeServicesByStorage.get(storage);
  if (!set) return;
  set.delete(service);
  if (set.size === 0) changeServicesByStorage.delete(storage);
}

function relatedChangeServices(storage: Storage, primary: ChangeService): ChangeService[] {
  const set = changeServicesByStorage.get(storage);
  if (!set || set.size === 0) return [primary];
  const result = new Set<ChangeService>(set);
  result.add(primary);
  return [...result];
}

const servicesWithPendingReads = new Set<ChangeService>();
let beforeExitRegistered = false;
let readStatsWarned = false;

function warnReadStatsFailureOnce(error: unknown): void {
  // Expected when storage is closed before a deferred timer/exit flush fires.
  if (error instanceof Error && error.message === "Storage is closed") return;
  if (readStatsWarned) return;
  readStatsWarned = true;
  const message = error instanceof Error ? error.message : String(error);
  console.warn(
    `loredesk: failed to update concept_stats read counters (further errors suppressed): ${message}`,
  );
}

function registerPendingService(service: ChangeService): void {
  servicesWithPendingReads.add(service);
  if (!beforeExitRegistered && typeof process !== "undefined" && typeof process.on === "function") {
    beforeExitRegistered = true;
    process.on("beforeExit", () => {
      for (const svc of [...servicesWithPendingReads]) {
        void svc.flushReadStats();
      }
    });
  }
}

interface ExistingLinkRow {
  ord: number;
  dst: string;
  label: string | null;
  weight: number;
  kind: string | null;
}

/** Normalises and validates a folder/section path (no leading or trailing slashes). */
export function normalizeSectionPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  validateConceptId(normalized);
  return normalized;
}

/**
 * Returns the effective content author of a specific concept revision.
 * For normal revisions this is the revision's change actor; for reverts it is
 * the content author of the revision whose content was restored.
 */
export async function contentAuthorOfRevision(
  db: Storage,
  conceptId: string,
  version: number,
): Promise<string | null> {
  const rev = await db.get<{ content_author: string | null; change_actor: string | null }>(
    `SELECT r.content_author, c.actor AS change_actor
     FROM concept_revisions r
     JOIN changes c ON c.id = r.change_id
     WHERE r.concept_id = ? AND r.version = ?`,
    [conceptId, version],
  );
  if (!rev) return null;
  return rev.content_author ?? rev.change_actor;
}

/**
 * Returns the effective content author of a concept's latest revision (following
 * revert chains via `concept_revisions.content_author`). Falls back to `concepts.author`
 * when no revision rows exist.
 */
export async function contentAuthorOf(db: Storage, conceptId: string): Promise<string | null> {
  const rev = await db.get<{ content_author: string | null; change_actor: string | null }>(
    `SELECT r.content_author, c.actor AS change_actor
     FROM concept_revisions r
     JOIN changes c ON c.id = r.change_id
     WHERE r.concept_id = ?
     ORDER BY r.version DESC
     LIMIT 1`,
    [conceptId],
  );
  if (rev) {
    return rev.content_author ?? rev.change_actor;
  }
  const row = await db.get<{ author: string | null }>("SELECT author FROM concepts WHERE id = ?", [
    conceptId,
  ]);
  return row?.author ?? null;
}

/** Loads all stored section descriptions keyed by normalized folder path. */
export async function loadSectionDescriptions(db: Storage): Promise<Record<string, string>> {
  const rows = await db.all<{ path: string; description: string }>(
    "SELECT path, description FROM sections ORDER BY path",
  );
  const out: Record<string, string> = {};
  for (const row of rows) {
    if (row.description.trim() !== "") out[row.path] = row.description;
  }
  return out;
}

interface ChangeMetaRow {
  id: number;
  change_id: number;
  kind: "link" | "salience" | "section";
  src: string;
  dst: string;
  before_weight: number | null;
  before_kind: string | null;
  after_weight: number | null;
  after_kind: string | null;
  before_salience: number | null;
  after_salience: number | null;
  before_description: string | null;
  after_description: string | null;
}

async function writeSectionDescription(
  tx: Storage,
  path: string,
  description: string,
  now: string,
): Promise<{ changed: boolean; normalized: string; before: string | null; after: string | null }> {
  const normalized = normalizeSectionPath(path);
  const trimmed = description.trim();
  const existing = await tx.get<{ description: string }>(
    "SELECT description FROM sections WHERE path = ?",
    [normalized],
  );
  const before = existing?.description ?? null;
  if (trimmed === "") {
    if (!existing) return { changed: false, normalized, before, after: null };
    await tx.run("DELETE FROM sections WHERE path = ?", [normalized]);
    return { changed: true, normalized, before, after: null };
  }
  if (existing && existing.description === trimmed) {
    return { changed: false, normalized, before, after: trimmed };
  }
  await tx.run(
    `INSERT INTO sections (path, description, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET description = excluded.description, updated_at = excluded.updated_at`,
    [normalized, trimmed, now],
  );
  return { changed: true, normalized, before, after: trimmed };
}

async function syncLinkMetaEntry(
  tx: Storage,
  src: string,
  dst: string,
  weight: number,
  kind: string | null,
): Promise<void> {
  if (weight !== DEFAULT_LINK_WEIGHT || kind !== null) {
    await tx.run(
      `INSERT INTO link_meta (src, dst, weight, kind) VALUES (?, ?, ?, ?)
       ON CONFLICT(src, dst) DO UPDATE SET weight = excluded.weight, kind = excluded.kind`,
      [src, dst, weight, kind],
    );
  } else {
    await tx.run("DELETE FROM link_meta WHERE src = ? AND dst = ?", [src, dst]);
  }
}

async function recordChangeMeta(
  tx: Storage,
  changeId: number,
  entry:
    | {
        kind: "link";
        src: string;
        dst: string;
        beforeWeight: number;
        beforeKind: string | null;
        afterWeight: number;
        afterKind: string | null;
      }
    | {
        kind: "salience";
        src: string;
        beforeSalience: number;
        afterSalience: number;
      }
    | {
        kind: "section";
        src: string;
        beforeDescription: string | null;
        afterDescription: string | null;
      },
): Promise<void> {
  if (entry.kind === "link") {
    await tx.run(
      `INSERT INTO change_meta (
         change_id, kind, src, dst, before_weight, before_kind, after_weight, after_kind
       ) VALUES (?, 'link', ?, ?, ?, ?, ?, ?)`,
      [
        changeId,
        entry.src,
        entry.dst,
        entry.beforeWeight,
        entry.beforeKind,
        entry.afterWeight,
        entry.afterKind,
      ],
    );
  } else if (entry.kind === "salience") {
    await tx.run(
      `INSERT INTO change_meta (
         change_id, kind, src, dst, before_salience, after_salience
       ) VALUES (?, 'salience', ?, '', ?, ?)`,
      [changeId, entry.src, entry.beforeSalience, entry.afterSalience],
    );
  } else {
    await tx.run(
      `INSERT INTO change_meta (
         change_id, kind, src, dst, before_description, after_description
       ) VALUES (?, 'section', ?, '', ?, ?)`,
      [changeId, entry.src, entry.beforeDescription, entry.afterDescription],
    );
  }
}

export function stateFromRow(row: ConceptRow): ConceptState {
  const state: ConceptState = {
    type: row.type,
    tags: JSON.parse(row.tags) as string[],
    extra: JSON.parse(row.extra) as Record<string, unknown>,
    status: row.status,
    body: row.body,
  };
  if (row.title !== null) state.title = row.title;
  if (row.description !== null) state.description = row.description;
  if (row.resource !== null) state.resource = row.resource;
  if (row.timestamp !== null) state.timestamp = row.timestamp;
  return state;
}

export function conceptFromState(
  id: string,
  state: ConceptState,
  meta: { author: string | null; version: number; updated_at: string },
  links: string[],
): Concept {
  const concept: Concept = {
    id,
    type: state.type,
    tags: state.tags,
    extra: state.extra,
    body: state.body,
    status: state.status,
    version: meta.version,
    updated_at: meta.updated_at,
    links,
  };
  if (state.title !== undefined) concept.title = state.title;
  if (state.description !== undefined) concept.description = state.description;
  if (state.resource !== undefined) concept.resource = state.resource;
  if (state.timestamp !== undefined) concept.timestamp = state.timestamp;
  if (meta.author !== null) concept.author = meta.author;
  if (state.project !== undefined) concept.project = state.project;
  return concept;
}

function uniqueInOrder(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

interface PlannedWrite {
  input: WriteInput;
  current: ConceptRow | undefined;
  next: ConceptState;
  noop: boolean;
}

export interface ChangeServiceOptions {
  storage: Storage;
  clock: Clock;
  agentWrites?: AgentWriteMode;
  readStatsFlushMs?: number;
  /** Optional post-commit hook notified with concept ids modified by a committed transaction. */
  onConceptsChanged?: (conceptIds: readonly string[]) => void;
}

export interface TransactOptions {
  /**
   * Pauses new read-stats flushes and awaits any in-flight flush before starting the
   * transaction so `scope.resetReadsSinceSleep()` cannot race with a concurrent flush.
   */
  coordinateReadStatsReset?: boolean;
}

/**
 * The only writer of concepts, concept_revisions, changes, links, tags, the FTS
 * index and events. Every mutation is one transaction that records a change.
 */
export class ChangeService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #agentWrites: AgentWriteMode;
  readonly #readStatsFlushMs: number;
  readonly #onConceptsChanged: ((conceptIds: readonly string[]) => void) | undefined;
  readonly #eventListeners = new Set<EventListener>();
  #pendingReads = new Map<string, PendingReadStat>();
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #flushInFlight: Promise<void> | undefined;
  #sleepResetEpoch = 0;
  #flushPausedCount = 0;
  #flushResumeWaiters: (() => void)[] = [];
  #closed = false;

  constructor(options: ChangeServiceOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock;
    this.#agentWrites = options.agentWrites ?? "published";
    this.#readStatsFlushMs = options.readStatsFlushMs ?? DEFAULT_READ_STATS_FLUSH_MS;
    this.#onConceptsChanged = options.onConceptsChanged;
    registerChangeServiceForStorage(this.#storage, this);
  }

  #notifyConceptsChanged(conceptIds: readonly string[]): void {
    if (!this.#onConceptsChanged || conceptIds.length === 0) return;
    try {
      this.#onConceptsChanged(uniqueInOrder(conceptIds));
    } catch {
      // Post-commit listeners must never fail a committed write.
    }
  }

  #notifyEvents(events: readonly EventItem[]): void {
    if (this.#eventListeners.size === 0 || events.length === 0) return;
    const listeners = [...this.#eventListeners];
    for (const event of events) {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // Post-commit listeners must never fail a committed write.
        }
      }
    }
  }

  /**
   * Subscribes to post-commit desk events emitted by `ChangeService`.
   * Returns an idempotent unsubscribe function.
   */
  subscribeEvents(listener: EventListener): () => void {
    this.#eventListeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.#eventListeners.delete(listener);
    };
  }

  /** Number of currently registered post-commit event listeners. */
  get eventListenerCount(): number {
    return this.#eventListeners.size;
  }

  /**
   * Filters and sanitizes a single event for an authenticated actor's ACL view.
   * Returns `null` when the event is hidden from the actor.
   */
  async filterEventForAcl(event: EventItem, acl: AclView): Promise<EventItem | null> {
    if (!hasReadRestrictions(acl)) {
      return event;
    }
    const eventCtx = await createEventAclContext(this.#storage, acl);
    const cleanPayload = await eventCtx.sanitizeEventPayload(
      event.kind,
      event.concept_id ?? null,
      event.payload,
    );
    if (cleanPayload === undefined) return null;
    const item: EventItem = {
      seq: event.seq,
      at: event.at,
      kind: event.kind,
      payload: cleanPayload,
    };
    if (event.actor !== undefined) item.actor = event.actor;
    if (event.concept_id !== undefined) item.concept_id = event.concept_id;
    return item;
  }

  #clearFlushTimer(): void {
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
  }

  #enqueueReadStats(
    ids: readonly string[],
    now: string,
    epochAtReadStart = this.#sleepResetEpoch,
  ): void {
    if (this.#closed || ids.length === 0) return;
    // If a sleep commit completed after this read began observing pre-commit state,
    // preserve total `reads` and `last_read_at` without reviving `reads_since_sleep`.
    const sleepDelta = epochAtReadStart === this.#sleepResetEpoch ? 1 : 0;
    for (const id of ids) {
      const existing = this.#pendingReads.get(id);
      if (existing) {
        existing.reads += 1;
        existing.readsSinceSleep += sleepDelta;
        if (now > existing.lastReadAt) existing.lastReadAt = now;
      } else {
        this.#pendingReads.set(id, {
          reads: 1,
          readsSinceSleep: sleepDelta,
          lastReadAt: now,
        });
      }
    }
    registerPendingService(this);
    if (this.#flushTimer === undefined && this.#readStatsFlushMs > 0) {
      this.#flushTimer = setTimeout(() => {
        this.#flushTimer = undefined;
        void this.flushReadStats();
      }, this.#readStatsFlushMs);
      this.#flushTimer.unref?.();
    }
  }

  #waitForFlushResume(): Promise<void> {
    if (this.#flushPausedCount === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#flushResumeWaiters.push(resolve);
    });
  }

  #pauseReadStatsFlush(): () => void {
    this.#flushPausedCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#flushPausedCount = Math.max(0, this.#flushPausedCount - 1);
      if (this.#flushPausedCount === 0 && this.#flushResumeWaiters.length > 0) {
        const waiters = this.#flushResumeWaiters;
        this.#flushResumeWaiters = [];
        for (const resolve of waiters) resolve();
      }
    };
  }

  async #awaitInFlightReadStatsFlush(): Promise<void> {
    while (this.#flushInFlight) {
      await this.#flushInFlight;
    }
  }

  #applyCommittedSleepReadReset(): void {
    this.#sleepResetEpoch += 1;
    for (const stat of this.#pendingReads.values()) {
      stat.readsSinceSleep = 0;
    }
  }

  async #writeReadStatsBatch(
    batch: Map<string, PendingReadStat>,
    epochAtStart: number,
  ): Promise<void> {
    try {
      await recordReadStatsBatch(
        this.#storage,
        [...batch.entries()],
        () => this.#sleepResetEpoch === epochAtStart,
      );
    } catch (error) {
      warnReadStatsFailureOnce(error);
    }
  }

  /**
   * Flushes any buffered concept_stats read increments to storage in one transaction.
   * Best-effort: storage failures (readonly DB, SQLITE_BUSY, closed) are swallowed.
   */
  async flushReadStats(): Promise<void> {
    this.#clearFlushTimer();
    while (this.#flushPausedCount > 0 || this.#flushInFlight) {
      if (this.#flushPausedCount > 0) {
        await this.#waitForFlushResume();
      }
      if (this.#flushInFlight) {
        await this.#flushInFlight;
      }
    }
    if (this.#pendingReads.size === 0) {
      servicesWithPendingReads.delete(this);
      return;
    }
    const epochAtStart = this.#sleepResetEpoch;
    const batch = this.#pendingReads;
    this.#pendingReads = new Map();
    const run = this.#writeReadStatsBatch(batch, epochAtStart);
    this.#flushInFlight = run;
    try {
      await run;
    } finally {
      if (this.#flushInFlight === run) this.#flushInFlight = undefined;
      if (this.#pendingReads.size === 0) servicesWithPendingReads.delete(this);
    }
    if (this.#pendingReads.size > 0) {
      await this.flushReadStats();
    }
  }

  /**
   * Flushes buffered read stats across this ChangeService and any sibling ChangeService
   * instances sharing the same Storage handle (e.g. directly constructed SleepService).
   */
  async flushAllReadStats(): Promise<void> {
    const related = relatedChangeServices(this.#storage, this);
    await Promise.all(related.map((svc) => svc.flushReadStats()));
  }

  /** Flushes buffered read counters and stops any pending flush timer before shutdown. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.flushReadStats();
    this.#clearFlushTimer();
    servicesWithPendingReads.delete(this);
    unregisterChangeServiceForStorage(this.#storage, this);
  }

  /** Create (no expected_version) or update (expected_version = current) a concept. */
  async write(
    actor: string,
    input: WriteInput,
    options: { acl?: AclView | null } = {},
  ): Promise<WriteResult> {
    const batchOptions: WriteBatchOptions = {};
    if (input.log !== undefined) batchOptions.log = input.log;
    if (options.acl !== undefined) batchOptions.acl = options.acl;
    const { results } = await this.writeBatch(actor, [input], batchOptions);
    const [result] = results;
    if (!result) throw new Error("writeBatch returned no result");
    return result;
  }

  /** Several writes as one change (an import, for example). All or nothing. */
  async writeBatch(
    actor: string,
    inputs: readonly WriteInput[],
    options: WriteBatchOptions = {},
  ): Promise<WriteBatchResult> {
    // Input shapes are validated by the zod contracts; core checks domain rules.
    const actorRef = parseActorId(actor);
    const draftOnly = this.#agentWrites === "draft" && actorRef.kind === "agent";
    const writeAcl = hasWriteRestrictions(options.acl) ? options.acl : null;
    const readAcl = hasReadRestrictions(options.acl) ? options.acl : null;
    const seen = new Set<string>();
    for (const input of inputs) {
      validateConceptId(input.id);
      if (seen.has(input.id)) {
        throw new LoredeskError("INVALID_ID", `${input.id} appears twice in one change`, {
          id: input.id,
        });
      }
      seen.add(input.id);
    }
    const changedIds: string[] = [];
    const emittedEvents: EventItem[] = [];
    const batchResult = await this.#storage.transaction(async (tx) => {
      const plans: PlannedWrite[] = [];
      for (const input of inputs) plans.push(await planWrite(tx, input, draftOnly, writeAcl));
      const changed = plans.filter((p) => !p.noop);
      let change: ChangeContext | undefined;
      if (changed.length > 0) {
        const message = options.log ?? (inputs.length === 1 ? inputs[0]?.log : undefined) ?? null;
        change = await openChange(tx, this.#clock, actor, options.kind ?? "write", message, null);
        const readyQueue: ReadyTransition[] = [];
        for (const plan of changed) {
          await putConcept(
            tx,
            change,
            plan.input.id,
            plan.next,
            plan.current,
            {},
            readyQueue,
            emittedEvents,
          );
          changedIds.push(plan.input.id);
        }
        if (readyQueue.length > 0) await emitReadyEvents(tx, change, readyQueue, emittedEvents);
      }
      const visibility = readAcl ? await loadCurrentAclVisibility(tx, readAcl) : undefined;
      const results: WriteResult[] = [];
      for (const plan of plans) {
        const row = await getRow(tx, plan.input.id);
        if (!row) throw new Error(`${plan.input.id} vanished during write`);
        let changeId = change?.id;
        if (plan.noop || changeId === undefined) {
          // ASSUMPTION: a write that changes nothing creates no change and no version.
          const rev = await tx.get<{ change_id: number }>(
            "SELECT change_id FROM concept_revisions WHERE concept_id = ? AND version = ?",
            [row.id, row.version],
          );
          changeId = rev?.change_id ?? 0;
        }
        results.push({
          id: row.id,
          version: row.version,
          status: row.status,
          broken_links: await brokenLinks(tx, row.id, row.body, visibility),
          change: formatChangeId(changeId),
        });
      }
      const out: WriteBatchResult = { results };
      if (change) out.change = formatChangeId(change.id);
      return out;
    });
    this.#notifyConceptsChanged(changedIds);
    this.#notifyEvents(emittedEvents);
    return batchResult;
  }

  /** Deletes a concept as a tombstone revision; revert brings it back. */
  async delete(
    actor: string,
    input: DeleteInput,
    options: { acl?: AclView | null } = {},
  ): Promise<DeleteResult> {
    validateConceptId(input.id);
    const actorRef = parseActorId(actor);
    const draftOnly = this.#agentWrites === "draft" && actorRef.kind === "agent";
    const acl = hasWriteRestrictions(options.acl) ? options.acl : null;
    const emittedEvents: EventItem[] = [];
    const deleteResult = await this.#storage.transaction(async (tx) => {
      if (acl !== null) {
        const idAccess = acl.accessFor(input.id);
        if (idAccess === "none") {
          throw new LoredeskError("NOT_FOUND", `${input.id} does not exist`, { id: input.id });
        }
        if (idAccess === "read") {
          throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
            id: input.id,
          });
        }
      }
      const current = await getRow(tx, input.id);
      if (!current)
        throw new LoredeskError("NOT_FOUND", `${input.id} does not exist`, { id: input.id });
      if (acl !== null) {
        const effective = await effectiveLiveConceptAccess(tx, acl, input.id);
        if (effective === "none") {
          throw new LoredeskError("NOT_FOUND", `${input.id} does not exist`, { id: input.id });
        }
        if (effective === "read") {
          throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
            id: input.id,
          });
        }
      }
      // ASSUMPTION: expected_version is optional for deletes; when given it must match.
      if (input.expected_version !== undefined && input.expected_version !== current.version) {
        throw new LoredeskError(
          "VERSION_CONFLICT",
          `${input.id} is at version ${current.version}, not ${input.expected_version}`,
          { id: input.id, current_version: current.version },
        );
      }
      if (draftOnly && current.status === "published") {
        throw new LoredeskError(
          "FORBIDDEN",
          "Agents may not delete a published concept in draft-only mode",
          { id: input.id, status: current.status },
        );
      }
      const change = await openChange(tx, this.#clock, actor, "write", input.log ?? null, null);
      const version = await putConcept(
        tx,
        change,
        input.id,
        null,
        current,
        {},
        undefined,
        emittedEvents,
      );
      return { id: input.id, version, change: formatChangeId(change.id) };
    });
    this.#notifyConceptsChanged([deleteResult.id]);
    this.#notifyEvents(emittedEvents);
    return deleteResult;
  }

  /** Reads concepts by id, now or as_of a change, tag or date. */
  async read(input: ReadInput, options: { acl?: AclView | null } = {}): Promise<ReadResult> {
    if (input.as_of === undefined) {
      await expireExpiredLeases(this);
    }
    const readEpoch = this.#sleepResetEpoch;
    return readConcepts(
      this.#storage,
      input,
      this.#clock.now(),
      (ids, at) => {
        this.#enqueueReadStats(ids, at, readEpoch);
      },
      options.acl,
    );
  }

  /**
   * Runs domain mutations (projects, tasks) in one transaction. The change row is
   * created on the first put, so a pure comment or lease update writes no revision.
   */
  async transact<T>(
    actor: string | null,
    kind: ChangeKind,
    message: string | null,
    fn: (scope: ChangeScope) => Promise<T>,
    options: TransactOptions = {},
  ): Promise<T> {
    if (actor !== null) parseActorId(actor);
    const related = options.coordinateReadStatsReset
      ? relatedChangeServices(this.#storage, this)
      : [];
    const releasePauses = related.map((svc) => svc.#pauseReadStatsFlush());
    try {
      if (related.length > 0) {
        await Promise.all(related.map((svc) => svc.#awaitInFlightReadStatsFlush()));
      }
      const changedIds = new Set<string>();
      const emittedEvents: EventItem[] = [];
      let readsSinceSleepReset = false;
      const txResult = await this.#storage.transaction(async (tx) => {
        const now = this.#clock.now();
        if (actor !== null) await ensureActor(tx, actor, now);
        let change: ChangeContext | undefined;
        const readyQueue: ReadyTransition[] = [];
        const scope: ChangeScope = {
          tx,
          actor,
          now,
          load: async (id) => {
            const row = await getRow(tx, id);
            return row ? { row, state: await loadState(tx, row) } : undefined;
          },
          put: async (id, next, putOptions = {}) => {
            validateConceptId(id);
            change ??= await openChange(tx, this.#clock, actor, kind, message, null);
            const version = await putConcept(
              tx,
              change,
              id,
              next,
              await getRow(tx, id),
              putOptions,
              readyQueue,
              emittedEvents,
            );
            changedIds.add(id);
            return version;
          },
          setLease: (id, lease) => setLease(tx, id, lease, now),
          setSectionDescription: async (path, description) => {
            const res = await writeSectionDescription(tx, path, description, now);
            if (res.changed) {
              change ??= await openChange(tx, this.#clock, actor, kind, message, null);
              await recordChangeMeta(tx, change.id, {
                kind: "section",
                src: res.normalized,
                beforeDescription: res.before,
                afterDescription: res.after,
              });
            }
            return res.changed;
          },
          setLinkMetadata: async (src, dst, weight, linkKind) => {
            const ordCol = linksOrderColumn(tx.dialect);
            const existing = await tx.get<{ weight: number; kind: string | null }>(
              `SELECT weight, kind FROM links WHERE src = ? AND dst = ? ORDER BY ${ordCol} LIMIT 1`,
              [src, dst],
            );
            if (!existing) return false;
            change ??= await openChange(tx, this.#clock, actor, kind, message, null);
            await tx.run("UPDATE links SET weight = ?, kind = ? WHERE src = ? AND dst = ?", [
              weight,
              linkKind,
              src,
              dst,
            ]);
            await syncLinkMetaEntry(tx, src, dst, weight, linkKind);
            await recordChangeMeta(tx, change.id, {
              kind: "link",
              src,
              dst,
              beforeWeight: existing.weight,
              beforeKind: existing.kind,
              afterWeight: weight,
              afterKind: linkKind,
            });
            return true;
          },
          setSalience: async (conceptId, salience) => {
            const concept = await tx.get<{ id: string }>("SELECT id FROM concepts WHERE id = ?", [
              conceptId,
            ]);
            if (!concept) return false;
            const existing = await tx.get<{ salience: number }>(
              "SELECT salience FROM concept_stats WHERE concept_id = ?",
              [conceptId],
            );
            const beforeSalience = existing?.salience ?? DEFAULT_CONCEPT_SALIENCE;
            change ??= await openChange(tx, this.#clock, actor, kind, message, null);
            await tx.run(
              `INSERT INTO concept_stats (concept_id, salience) VALUES (?, ?)
               ON CONFLICT(concept_id) DO UPDATE SET salience = excluded.salience`,
              [conceptId, salience],
            );
            await recordChangeMeta(tx, change.id, {
              kind: "salience",
              src: conceptId,
              beforeSalience,
              afterSalience: salience,
            });
            return true;
          },
          resetReadsSinceSleep: async () => {
            await tx.run("UPDATE concept_stats SET reads_since_sleep = 0");
            readsSinceSleepReset = true;
          },
          event: async (eventKind, conceptId, payload) => {
            await appendEvent(
              tx,
              change ?? { id: 0, actor, at: now, kind },
              eventKind,
              conceptId,
              payload,
              emittedEvents,
            );
          },
          read: (input, readOptions) => {
            const readEpoch = this.#sleepResetEpoch;
            return readConcepts(
              tx,
              input,
              now,
              (ids, at) => {
                this.#enqueueReadStats(ids, at, readEpoch);
              },
              readOptions?.acl,
            );
          },
          change: () => (change ? formatChangeId(change.id) : undefined),
          changeId: () => change?.id,
        };
        const result = await fn(scope);
        if (change && readyQueue.length > 0) {
          await emitReadyEvents(tx, change, readyQueue, emittedEvents);
        }
        return result;
      });
      if (readsSinceSleepReset) {
        const targets = related.length > 0 ? related : relatedChangeServices(this.#storage, this);
        for (const svc of targets) {
          svc.#applyCommittedSleepReadReset();
        }
      }
      if (changedIds.size > 0) {
        this.#notifyConceptsChanged([...changedIds]);
      }
      this.#notifyEvents(emittedEvents);
      return txResult;
    } finally {
      for (const release of releasePauses) release();
    }
  }

  async #loadVisibleHistoryRows(id: string, acl: AclView) {
    const allRowsAsc = await this.#storage.all<{
      version: number;
      change_id: number;
      snapshot: string | null;
      body_hash: string | null;
      body_delta: Uint8Array | null;
      at: string;
      actor: string | null;
      kind: string;
      message: string | null;
    }>(
      `SELECT r.version, r.change_id, r.snapshot, r.body_hash, r.body_delta,
              c.at, c.actor, c.kind, c.message
       FROM concept_revisions r JOIN changes c ON c.id = r.change_id
       WHERE r.concept_id = ? ORDER BY r.version ASC`,
      [id],
    );
    const visibleAsc: typeof allRowsAsc = [];
    let currentlyVisible = false;
    for (const row of allRowsAsc) {
      if (row.snapshot !== null) {
        const meta = decodeMeta(row.snapshot);
        if (!canReadConceptState(acl, id, meta)) {
          currentlyVisible = false;
          continue;
        }
        currentlyVisible = true;
        visibleAsc.push(row);
      } else if (currentlyVisible) {
        currentlyVisible = false;
        visibleAsc.push(row);
      }
    }
    return { allRowsAsc, visibleAsc };
  }

  /** Revisions of one concept, newest first. */
  async history(id: string, options: { acl?: AclView | null } = {}): Promise<HistoryEntry[]> {
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    if (acl === null) {
      const rowsAsc = await this.#storage.all<{
        version: number;
        change_id: number;
        snapshot: string | null;
        body_hash: string | null;
        body_delta: Uint8Array | null;
        at: string;
        actor: string | null;
        kind: string;
        message: string | null;
      }>(
        `SELECT r.version, r.change_id, r.snapshot, r.body_hash, r.body_delta,
                c.at, c.actor, c.kind, c.message
         FROM concept_revisions r JOIN changes c ON c.id = r.change_id
         WHERE r.concept_id = ? ORDER BY r.version ASC`,
        [id],
      );
      if (rowsAsc.length === 0)
        throw new LoredeskError("NOT_FOUND", `${id} has no history`, { id });
      const bodies = await reconstructRevisionBodies(this.#storage, id, rowsAsc);
      let prevBody: string | undefined;
      const entriesAsc = rowsAsc.map((row) => {
        const entry: HistoryEntry = {
          version: row.version,
          change: formatChangeId(row.change_id),
          at: row.at,
          kind: row.kind,
          deleted: row.snapshot === null,
        };
        if (row.actor !== null) entry.actor = row.actor;
        if (row.message !== null) entry.message = row.message;
        if (row.snapshot !== null) {
          const meta = decodeMeta(row.snapshot);
          const body = bodies.get(row.version) ?? "";
          const { additions, deletions } = countBodyLineDiff(prevBody, body);
          prevBody = body;
          entry.status = meta.status;
          if (meta.title !== undefined) entry.title = meta.title;
          entry.additions = additions;
          entry.deletions = deletions;
          const verifiedBy = extractVerifiedBy(meta);
          if (verifiedBy !== undefined) entry.verified_by = verifiedBy;
        } else {
          const { additions, deletions } = countBodyLineDiff(prevBody, undefined);
          prevBody = undefined;
          entry.additions = additions;
          entry.deletions = deletions;
        }
        return entry;
      });
      return entriesAsc.reverse();
    }

    if (!acl.canRead(id)) {
      throw new LoredeskError("NOT_FOUND", `${id} has no history`, { id });
    }
    const { allRowsAsc, visibleAsc } = await this.#loadVisibleHistoryRows(id, acl);
    if (visibleAsc.length === 0) {
      throw new LoredeskError("NOT_FOUND", `${id} has no history`, { id });
    }
    const changeIds = [...new Set(visibleAsc.map((r) => r.change_id))];
    const [classified, bodies] = await Promise.all([
      classifyChangesForAcl(this.#storage, changeIds, acl),
      reconstructRevisionBodies(this.#storage, id, allRowsAsc),
    ]);
    let bodyRedactor: AclBodyRedactor | undefined;
    if (
      hasReadOnlyAndHiddenRules(acl) &&
      visibleAsc.some(
        (r) =>
          r.snapshot !== null &&
          effectiveConceptStateAccess(acl, id, decodeMeta(r.snapshot)) === "read",
      )
    ) {
      bodyRedactor = await loadCurrentAclBodyRedactor(this.#storage, acl);
    }
    let prevBody: string | undefined;
    const entriesAsc = visibleAsc.map((row) => {
      const entry: HistoryEntry = {
        version: row.version,
        change: formatChangeId(row.change_id),
        at: row.at,
        kind: row.kind,
        deleted: row.snapshot === null,
      };
      if (row.actor !== null) entry.actor = row.actor;
      if (row.message !== null && !classified.get(row.change_id)?.hasHidden) {
        entry.message = row.message;
      }
      if (row.snapshot !== null) {
        const meta = decodeMeta(row.snapshot);
        const rawBody = bodies.get(row.version) ?? "";
        const effectiveState = bodyRedactor
          ? bodyRedactor.redactStateIfReadOnly(id, { ...meta, body: rawBody })
          : { ...meta, body: rawBody };
        const { additions, deletions } = countBodyLineDiff(prevBody, effectiveState.body);
        prevBody = effectiveState.body;
        entry.status = meta.status;
        if (meta.title !== undefined) entry.title = meta.title;
        entry.additions = additions;
        entry.deletions = deletions;
        const verifiedBy = extractVerifiedBy(effectiveState);
        if (verifiedBy !== undefined) entry.verified_by = verifiedBy;
      } else {
        const { additions, deletions } = countBodyLineDiff(prevBody, undefined);
        prevBody = undefined;
        entry.additions = additions;
        entry.deletions = deletions;
      }
      return entry;
    });
    return entriesAsc.reverse();
  }

  /** Frontmatter changes and a unified body diff between two versions. */
  async diff(
    id: string,
    from: number,
    to: number,
    options: { acl?: AclView | null } = {},
  ): Promise<DiffResult> {
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;
    if (acl !== null) {
      if (!acl.canRead(id)) {
        throw new LoredeskError("NOT_FOUND", `${id} has no version ${from}`, { id, from, to });
      }
      const { visibleAsc } = await this.#loadVisibleHistoryRows(id, acl);
      const visibleVersions = new Set(visibleAsc.map((r) => r.version));
      if (!visibleVersions.has(from) || !visibleVersions.has(to)) {
        throw new LoredeskError(
          "NOT_FOUND",
          `${id} has no version ${!visibleVersions.has(from) ? from : to}`,
          { id, from, to },
        );
      }
    }
    const [a, b] = await Promise.all([
      loadRevisionState(this.#storage, id, from),
      loadRevisionState(this.#storage, id, to),
    ]);
    if (a === undefined || b === undefined) {
      throw new LoredeskError("NOT_FOUND", `${id} has no version ${a === undefined ? from : to}`, {
        id,
        from,
        to,
      });
    }
    let stateA = a;
    let stateB = b;
    if (
      acl !== null &&
      hasReadOnlyAndHiddenRules(acl) &&
      ((a !== null && effectiveConceptStateAccess(acl, id, a) === "read") ||
        (b !== null && effectiveConceptStateAccess(acl, id, b) === "read"))
    ) {
      const bodyRedactor = await loadCurrentAclBodyRedactor(this.#storage, acl);
      if (bodyRedactor) {
        if (a !== null) stateA = bodyRedactor.redactStateIfReadOnly(id, a);
        if (b !== null) stateB = bodyRedactor.redactStateIfReadOnly(id, b);
      }
    }
    const bodyA = stateA?.body ?? "";
    const bodyB = stateB?.body ?? "";
    return {
      id,
      from,
      to,
      frontmatter: frontmatterChanges(stateA, stateB),
      patch:
        bodyA === bodyB ? "" : createTwoFilesPatch(`${id}@${from}`, `${id}@${to}`, bodyA, bodyB),
    };
  }

  /**
   * Undoes a whole change (`c-193`) or restores one concept version (`id@4`),
   * as a new revert change. Nothing is lost: the reverted states stay in history.
   */
  async revert(
    actor: string,
    target: string,
    options: { log?: string; expected_version?: number; acl?: AclView | null } = {},
  ): Promise<RevertResult> {
    const actorRef = parseActorId(actor);
    const draftOnly = this.#agentWrites === "draft" && actorRef.kind === "agent";
    const acl = hasWriteRestrictions(options.acl) ? options.acl : null;
    const changeId = parseChangeId(target);
    const at = /^(.+)@(\d+)$/.exec(target);
    if (changeId === undefined && !at) {
      throw new LoredeskError(
        "INVALID_ID",
        "Revert target must be c-<n> or <concept id>@<version>",
        {
          target,
        },
      );
    }
    const emittedEvents: EventItem[] = [];
    const revertResult = await this.#storage.transaction(async (tx) => {
      const wanted: { id: string; state: ConceptState | null; contentAuthor?: string | null }[] =
        [];
      const overwritten: string[] = [];
      let reverts: number | null = null;
      if (changeId !== undefined) {
        const exists = await tx.get("SELECT id FROM changes WHERE id = ?", [changeId]);
        if (!exists)
          throw new LoredeskError("NOT_FOUND", `Change ${target} does not exist`, { target });
        reverts = changeId;
        const touched = await tx.all<{ concept_id: string; min_v: number; max_v: number }>(
          `SELECT concept_id, MIN(version) AS min_v, MAX(version) AS max_v
           FROM concept_revisions WHERE change_id = ? GROUP BY concept_id ORDER BY concept_id`,
          [changeId],
        );
        for (const t of touched) {
          const prevRev = await tx.get<{ v: number | null }>(
            "SELECT MAX(version) AS v FROM concept_revisions WHERE concept_id = ? AND version < ?",
            [t.concept_id, t.min_v],
          );
          const prevVersion = prevRev?.v ?? undefined;
          if (prevVersion === undefined && t.min_v > 1) {
            throw new LoredeskError(
              "INVALID_INPUT",
              `Cannot revert ${target}: predecessor revision of '${t.concept_id}' before version ${t.min_v} was squashed by history retention; reverting to a specific retained version via '${t.concept_id}@<version>' is still possible`,
              { target, id: t.concept_id, min_v: t.min_v },
            );
          }
          const before =
            prevVersion !== undefined
              ? await loadRevisionState(tx, t.concept_id, prevVersion)
              : undefined;
          const restoredAuthor =
            prevVersion !== undefined
              ? await contentAuthorOfRevision(tx, t.concept_id, prevVersion)
              : undefined;
          wanted.push({
            id: t.concept_id,
            state: before ?? null,
            ...(restoredAuthor !== undefined ? { contentAuthor: restoredAuthor } : {}),
          });
          const latest = await tx.get<{ v: number }>(
            "SELECT MAX(version) AS v FROM concept_revisions WHERE concept_id = ?",
            [t.concept_id],
          );
          // ASSUMPTION: later edits are overwritten (and reported); they stay in history.
          if ((latest?.v ?? 0) > t.max_v) overwritten.push(t.concept_id);
        }

        if (acl !== null) {
          let hasHidden = false;
          let hasReadOnly = false;
          const changeRevs = await tx.all<{ concept_id: string; snapshot: string | null }>(
            "SELECT concept_id, snapshot FROM concept_revisions WHERE change_id = ?",
            [changeId],
          );
          const snapshotsByConcept = new Map<string, string[]>();
          for (const rev of changeRevs) {
            if (rev.snapshot === null) continue;
            let list = snapshotsByConcept.get(rev.concept_id);
            if (!list) {
              list = [];
              snapshotsByConcept.set(rev.concept_id, list);
            }
            list.push(rev.snapshot);
          }

          for (const item of wanted) {
            let access = await effectiveLiveConceptAccess(tx, acl, item.id);
            if (item.state !== null) {
              access = minAclAccess(access, effectiveConceptStateAccess(acl, item.id, item.state));
            }
            for (const snap of snapshotsByConcept.get(item.id) ?? []) {
              access = minAclAccess(
                access,
                effectiveConceptStateAccess(acl, item.id, decodeMeta(snap)),
              );
            }
            if (access === "none") {
              hasHidden = true;
              break;
            }
            if (access === "read") {
              hasReadOnly = true;
            }
          }

          if (!hasHidden) {
            const metaRows = await tx.all<{
              kind: "link" | "salience" | "section";
              src: string;
              dst: string;
            }>("SELECT kind, src, dst FROM change_meta WHERE change_id = ?", [changeId]);
            if (metaRows.length > 0) {
              const eventCtx = hasReadRestrictions(acl)
                ? await createEventAclContext(tx, acl)
                : undefined;
              for (const meta of metaRows) {
                if (meta.kind === "section") {
                  if (!canReadSectionPath(acl, meta.src)) {
                    hasHidden = true;
                    break;
                  }
                  if (!canWriteSectionPath(acl, meta.src)) {
                    hasReadOnly = true;
                  }
                } else if (meta.kind === "link") {
                  const srcReadable = eventCtx
                    ? await eventCtx.canReadConcept(meta.src)
                    : acl.canRead(meta.src);
                  const dstReadable = eventCtx
                    ? await eventCtx.canReadConcept(meta.dst)
                    : acl.canRead(meta.dst);
                  if (!srcReadable || !dstReadable) {
                    hasHidden = true;
                    break;
                  }
                  const srcAccess = await effectiveLiveConceptAccess(tx, acl, meta.src);
                  if (srcAccess === "none") {
                    hasHidden = true;
                    break;
                  }
                  if (srcAccess === "read") {
                    hasReadOnly = true;
                  }
                } else {
                  const srcReadable = eventCtx
                    ? await eventCtx.canReadConcept(meta.src)
                    : acl.canRead(meta.src);
                  if (!srcReadable) {
                    hasHidden = true;
                    break;
                  }
                  const srcAccess = await effectiveLiveConceptAccess(tx, acl, meta.src);
                  if (srcAccess === "none") {
                    hasHidden = true;
                    break;
                  }
                  if (srcAccess === "read") {
                    hasReadOnly = true;
                  }
                }
              }
            }
          }

          if (hasHidden) {
            throw new LoredeskError("NOT_FOUND", `Change ${target} does not exist`, { target });
          }
          if (hasReadOnly) {
            throw new LoredeskError("FORBIDDEN", `Write access denied for revert of ${target}`, {
              target,
            });
          }
        }
      } else if (at?.[1] && at[2]) {
        const id = at[1];
        validateConceptId(id);
        const targetVersion = Number.parseInt(at[2], 10);
        if (acl !== null) {
          const idAccess = acl.accessFor(id);
          if (idAccess === "none") {
            throw new LoredeskError("NOT_FOUND", `${target} does not exist`, { target });
          }
          if (idAccess === "read") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${id}'`, {
              id,
              target,
            });
          }
        }
        const state = await loadRevisionState(tx, id, targetVersion);
        if (state === undefined)
          throw new LoredeskError("NOT_FOUND", `${target} does not exist`, { target });
        if (acl !== null) {
          let access = await effectiveLiveConceptAccess(tx, acl, id);
          if (state !== null) {
            access = minAclAccess(access, effectiveConceptStateAccess(acl, id, state));
          } else {
            const prev = await tx.get<{ snapshot: string }>(
              `SELECT snapshot FROM concept_revisions
               WHERE concept_id = ? AND version < ? AND snapshot IS NOT NULL
               ORDER BY version DESC LIMIT 1`,
              [id, targetVersion],
            );
            if (prev !== undefined) {
              access = minAclAccess(
                access,
                effectiveConceptStateAccess(acl, id, decodeMeta(prev.snapshot)),
              );
            }
          }
          if (access === "none") {
            throw new LoredeskError("NOT_FOUND", `${target} does not exist`, { target });
          }
          if (access === "read") {
            throw new LoredeskError("FORBIDDEN", `Write access denied for '${id}'`, {
              id,
              target,
            });
          }
        }
        if (options.expected_version !== undefined) {
          const latestRow = await tx.get<{ v: number | null }>(
            "SELECT MAX(version) AS v FROM concept_revisions WHERE concept_id = ?",
            [id],
          );
          const currentVersion = latestRow?.v ?? 0;
          if (currentVersion !== options.expected_version) {
            throw new LoredeskError(
              "CONFLICT",
              `Concept '${id}' changed while viewing (expected v${options.expected_version}, now v${currentVersion})`,
              { id, expected_version: options.expected_version, current_version: currentVersion },
            );
          }
        }
        const restoredAuthor = await contentAuthorOfRevision(tx, id, targetVersion);
        wanted.push({ id, state, contentAuthor: restoredAuthor });
      }

      if (draftOnly) {
        // Prevent draft-only agents from publishing, deleting, or mutating published concepts
        // (or published metadata) via revert.
        for (const item of wanted) {
          if (item.state !== null && item.state.status === "published") {
            throw new LoredeskError(
              "FORBIDDEN",
              "Agents may not revert to a published concept in draft-only mode",
              { id: item.id, status: item.state.status },
            );
          }
          const liveRow = await tx.get<{ status: ConceptStatus }>(
            "SELECT status FROM concepts WHERE id = ?",
            [item.id],
          );
          if (liveRow?.status === "published") {
            throw new LoredeskError(
              "FORBIDDEN",
              "Agents may not revert or delete a published concept in draft-only mode",
              { id: item.id, status: liveRow.status },
            );
          }
        }
        if (changeId !== undefined) {
          const metaRows = await tx.all<ChangeMetaRow>(
            "SELECT * FROM change_meta WHERE change_id = ? ORDER BY id DESC",
            [changeId],
          );
          for (const row of metaRows) {
            if (row.kind === "link" || row.kind === "salience") {
              const liveRow = await tx.get<{ status: ConceptStatus }>(
                "SELECT status FROM concepts WHERE id = ?",
                [row.src],
              );
              if (liveRow?.status === "published") {
                throw new LoredeskError(
                  "FORBIDDEN",
                  "Agents may not revert metadata on a published concept in draft-only mode",
                  { id: row.src, kind: row.kind, status: liveRow.status },
                );
              }
            } else if (row.kind === "section") {
              throw new LoredeskError(
                "FORBIDDEN",
                "Agents may not revert section metadata in draft-only mode",
                { section: row.src, kind: row.kind },
              );
            }
          }
        }
      }

      // Order multi-concept reverts so FK constraints hold:
      // 1. Restore/update non-tasks (incl. projects) before tasks.
      // 2. Restore/update tasks in topological order (parents/targets before dependents).
      // 3. Delete tasks before non-tasks, in reverse topological order (dependents before parents/targets).
      const restoreNonTasks = wanted.filter(
        (item) => item.state !== null && item.state.task === undefined,
      );
      const restoreTasks = wanted.filter(
        (item) => item.state !== null && item.state.task !== undefined,
      );
      const deleteItems = wanted.filter((item) => item.state === null);

      const orderedRestoreTasks: typeof restoreTasks = [];
      if (restoreTasks.length <= 1) {
        orderedRestoreTasks.push(...restoreTasks);
      } else {
        const byId = new Map(restoreTasks.map((item) => [item.id, item]));
        const inDegree = new Map<string, number>();
        const outgoing = new Map<string, string[]>();
        for (const item of restoreTasks) {
          inDegree.set(item.id, 0);
          outgoing.set(item.id, []);
        }
        for (const item of restoreTasks) {
          const task = item.state?.task;
          if (!task) continue;
          const refs = new Set<string>();
          if (task.parent && task.parent !== item.id && byId.has(task.parent)) {
            refs.add(task.parent);
          }
          if (task.blocks && task.blocks !== item.id && byId.has(task.blocks)) {
            refs.add(task.blocks);
          }
          for (const dep of task.depends_on) {
            if (dep !== item.id && byId.has(dep)) refs.add(dep);
          }
          for (const targetId of refs) {
            outgoing.get(targetId)?.push(item.id);
            inDegree.set(item.id, (inDegree.get(item.id) ?? 0) + 1);
          }
        }
        const queue = restoreTasks
          .filter((item) => (inDegree.get(item.id) ?? 0) === 0)
          .map((item) => item.id)
          .sort();
        const placed = new Set<string>();
        while (queue.length > 0) {
          const nextId = queue.shift();
          if (!nextId) break;
          const item = byId.get(nextId);
          if (!item) continue;
          orderedRestoreTasks.push(item);
          placed.add(nextId);
          for (const depId of outgoing.get(nextId) ?? []) {
            const deg = (inDegree.get(depId) ?? 0) - 1;
            inDegree.set(depId, deg);
            if (deg === 0) {
              queue.push(depId);
              queue.sort();
            }
          }
        }
        for (const item of restoreTasks) {
          if (!placed.has(item.id)) orderedRestoreTasks.push(item);
        }
      }

      const orderedDeleteItems: typeof deleteItems = [];
      if (deleteItems.length <= 1) {
        orderedDeleteItems.push(...deleteItems);
      } else {
        const deleteIds = deleteItems.map((item) => item.id);
        const liveTaskRows: {
          concept_id: string;
          parent_id: string | null;
          blocks: string | null;
        }[] = [];
        for (let i = 0; i < deleteIds.length; i += 400) {
          const chunk = deleteIds.slice(i, i + 400);
          const placeholders = chunk.map(() => "?").join(", ");
          const rows = await tx.all<{
            concept_id: string;
            parent_id: string | null;
            blocks: string | null;
          }>(
            `SELECT concept_id, parent_id, blocks FROM tasks WHERE concept_id IN (${placeholders})`,
            chunk,
          );
          liveTaskRows.push(...rows);
        }
        const liveTaskMap = new Map(liveTaskRows.map((r) => [r.concept_id, r]));
        const deleteTasks = deleteItems.filter((item) => liveTaskMap.has(item.id));
        const deleteOther = deleteItems.filter((item) => !liveTaskMap.has(item.id));
        if (deleteTasks.length <= 1) {
          orderedDeleteItems.push(...deleteTasks, ...deleteOther);
        } else {
          const byId = new Map(deleteTasks.map((item) => [item.id, item]));
          const refsByTask = new Map<string, string[]>();
          const refCount = new Map<string, number>();
          for (const item of deleteTasks) {
            refsByTask.set(item.id, []);
            refCount.set(item.id, 0);
          }
          for (const item of deleteTasks) {
            const row = liveTaskMap.get(item.id);
            if (!row) continue;
            const targets = new Set<string>();
            if (row.parent_id && row.parent_id !== item.id && byId.has(row.parent_id)) {
              targets.add(row.parent_id);
            }
            if (row.blocks && row.blocks !== item.id && byId.has(row.blocks)) {
              targets.add(row.blocks);
            }
            for (const targetId of targets) {
              refsByTask.get(item.id)?.push(targetId);
              refCount.set(targetId, (refCount.get(targetId) ?? 0) + 1);
            }
          }
          const queue = deleteTasks
            .filter((item) => (refCount.get(item.id) ?? 0) === 0)
            .map((item) => item.id)
            .sort();
          const placed = new Set<string>();
          while (queue.length > 0) {
            const nextId = queue.shift();
            if (!nextId) break;
            const item = byId.get(nextId);
            if (!item) continue;
            orderedDeleteItems.push(item);
            placed.add(nextId);
            for (const targetId of refsByTask.get(nextId) ?? []) {
              const deg = (refCount.get(targetId) ?? 0) - 1;
              refCount.set(targetId, deg);
              if (deg === 0) {
                queue.push(targetId);
                queue.sort();
              }
            }
          }
          for (const item of deleteTasks) {
            if (!placed.has(item.id)) orderedDeleteItems.push(item);
          }
          orderedDeleteItems.push(...deleteOther);
        }
      }

      const orderedWanted = [...restoreNonTasks, ...orderedRestoreTasks, ...orderedDeleteItems];

      const reverted: RevertResult["reverted"] = [];
      let change: ChangeContext | undefined;
      const readyQueue: ReadyTransition[] = [];
      for (const item of orderedWanted) {
        const current = await getRow(tx, item.id);
        const currentState = current ? await loadState(tx, current) : undefined;
        if (item.state === null ? !current : currentState && sameState(currentState, item.state)) {
          continue;
        }
        change ??= await openChange(
          tx,
          this.#clock,
          actor,
          "revert",
          options.log ?? `revert ${target}`,
          reverts,
        );
        const putOptions: PutOptions =
          item.contentAuthor !== undefined ? { contentAuthor: item.contentAuthor } : {};
        const version = await putConcept(
          tx,
          change,
          item.id,
          item.state,
          current,
          putOptions,
          readyQueue,
          emittedEvents,
        );
        reverted.push({ id: item.id, version, deleted: item.state === null });
      }

      // Restore metadata changes recorded in `change_meta` (link weights/kinds, salience,
      // section descriptions) in reverse order AFTER concept revisions are restored so
      // recreated links and un-archived concepts receive their exact pre-change metadata.
      if (changeId !== undefined) {
        const metaRows = await tx.all<ChangeMetaRow>(
          "SELECT * FROM change_meta WHERE change_id = ? ORDER BY id DESC",
          [changeId],
        );
        const now = this.#clock.now();
        for (const row of metaRows) {
          if (row.kind === "link") {
            const targetWeight = row.before_weight ?? DEFAULT_LINK_WEIGHT;
            const targetKind = row.before_kind;
            const ordCol = linksOrderColumn(tx.dialect);
            const currentLink = await tx.get<{ weight: number; kind: string | null }>(
              `SELECT weight, kind FROM links WHERE src = ? AND dst = ? ORDER BY ${ordCol} LIMIT 1`,
              [row.src, row.dst],
            );
            const currentMeta = await tx.get<{ weight: number; kind: string | null }>(
              "SELECT weight, kind FROM link_meta WHERE src = ? AND dst = ?",
              [row.src, row.dst],
            );
            const curWeight = currentLink?.weight ?? currentMeta?.weight ?? DEFAULT_LINK_WEIGHT;
            const curKind = currentLink ? currentLink.kind : (currentMeta?.kind ?? null);
            const linkNeedsUpdate =
              currentLink !== undefined &&
              (currentLink.weight !== targetWeight || currentLink.kind !== targetKind);
            const metaNeedsUpdate =
              (currentMeta?.weight ?? DEFAULT_LINK_WEIGHT) !== targetWeight ||
              (currentMeta?.kind ?? null) !== targetKind;
            if (!linkNeedsUpdate && !metaNeedsUpdate) continue;
            change ??= await openChange(
              tx,
              this.#clock,
              actor,
              "revert",
              options.log ?? `revert ${target}`,
              reverts,
            );
            if (currentLink !== undefined) {
              await tx.run("UPDATE links SET weight = ?, kind = ? WHERE src = ? AND dst = ?", [
                targetWeight,
                targetKind,
                row.src,
                row.dst,
              ]);
            }
            await syncLinkMetaEntry(tx, row.src, row.dst, targetWeight, targetKind);
            await recordChangeMeta(tx, change.id, {
              kind: "link",
              src: row.src,
              dst: row.dst,
              beforeWeight: curWeight,
              beforeKind: curKind,
              afterWeight: targetWeight,
              afterKind: targetKind,
            });
          } else if (row.kind === "salience") {
            const concept = await tx.get<{ id: string }>("SELECT id FROM concepts WHERE id = ?", [
              row.src,
            ]);
            if (!concept) continue;
            const targetSalience = row.before_salience ?? DEFAULT_CONCEPT_SALIENCE;
            const currentStat = await tx.get<{ salience: number }>(
              "SELECT salience FROM concept_stats WHERE concept_id = ?",
              [row.src],
            );
            const curSalience = currentStat?.salience ?? DEFAULT_CONCEPT_SALIENCE;
            if (curSalience === targetSalience) continue;
            change ??= await openChange(
              tx,
              this.#clock,
              actor,
              "revert",
              options.log ?? `revert ${target}`,
              reverts,
            );
            await tx.run(
              `INSERT INTO concept_stats (concept_id, salience) VALUES (?, ?)
               ON CONFLICT(concept_id) DO UPDATE SET salience = excluded.salience`,
              [row.src, targetSalience],
            );
            await recordChangeMeta(tx, change.id, {
              kind: "salience",
              src: row.src,
              beforeSalience: curSalience,
              afterSalience: targetSalience,
            });
          } else if (row.kind === "section") {
            const res = await writeSectionDescription(
              tx,
              row.src,
              row.before_description ?? "",
              now,
            );
            if (!res.changed) continue;
            change ??= await openChange(
              tx,
              this.#clock,
              actor,
              "revert",
              options.log ?? `revert ${target}`,
              reverts,
            );
            await recordChangeMeta(tx, change.id, {
              kind: "section",
              src: res.normalized,
              beforeDescription: res.before,
              afterDescription: res.after,
            });
          }
        }
      }

      const result: RevertResult = { reverted, overwritten };
      if (change) {
        result.change = formatChangeId(change.id);
        if (readyQueue.length > 0) await emitReadyEvents(tx, change, readyQueue, emittedEvents);
        await appendEvent(
          tx,
          change,
          "change.reverted",
          null,
          {
            change: result.change,
            target,
            concepts: reverted.map((r) => r.id),
          },
          emittedEvents,
        );
      }
      return result;
    });
    if (revertResult.reverted.length > 0) {
      this.#notifyConceptsChanged(revertResult.reverted.map((r) => r.id));
    }
    this.#notifyEvents(emittedEvents);
    return revertResult;
  }

  /** Names the current state (the latest change). */
  async tag(actor: string, name: string): Promise<TagResult> {
    // ASSUMPTION: tags are desk-wide names pointing to the latest change id and do not
    // reveal concept content, so tag creation remains allowed regardless of path-prefix ACL.
    parseActorId(actor);
    // Tags must not look like change ids or dates, so as_of stays unambiguous.
    if (
      !TAG_NAME.test(name) ||
      name.length > 100 ||
      parseChangeId(name) !== undefined ||
      /^\d{4}-\d{2}-\d{2}/.test(name)
    ) {
      throw new LoredeskError(
        "INVALID_ID",
        "Tag must match [a-z0-9][a-z0-9._-]* and not look like c-<n> or a date",
        {
          name,
        },
      );
    }
    return this.#storage.transaction(async (tx) => {
      const latest = await tx.get<{ id: number | null }>("SELECT MAX(id) AS id FROM changes");
      if (!latest?.id) throw new LoredeskError("NOT_FOUND", "There are no changes to tag yet");
      const existing = await tx.get("SELECT name FROM tags WHERE name = ?", [name]);
      // ASSUMPTION: tags are immutable; there is no dedicated error code, so INVALID_ID.
      if (existing) throw new LoredeskError("INVALID_ID", `Tag ${name} already exists`, { name });
      await tx.run(
        "INSERT INTO tags (name, change_id, created_by, created_at) VALUES (?, ?, ?, ?)",
        [name, latest.id, actor, this.#clock.now()],
      );
      return { name, change: formatChangeId(latest.id) };
    });
  }

  /**
   * Lists a page of recorded changes, newest first, with optional actor/kind filters
   * and cursor pagination via `before` (change id `c-<n>` or positive integer).
   */
  async listChangesPage(
    query: ListChangesQuery = {},
    options: { acl?: AclView | null } = {},
  ): Promise<{ changes: ChangeSummary[]; next_cursor?: string }> {
    const baseClauses: string[] = [];
    const baseParams: (string | number)[] = [];
    if (query.actor !== undefined) {
      baseClauses.push("actor = ?");
      baseParams.push(query.actor);
    }
    if (query.kind !== undefined) {
      baseClauses.push("kind = ?");
      baseParams.push(query.kind);
    }
    let beforeId: number | undefined;
    if (query.before !== undefined) {
      const trimmed = query.before.trim();
      const parsed =
        parseChangeId(trimmed) ??
        (/^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : undefined);
      if (parsed === undefined || !Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new LoredeskError(
          "INVALID_ID",
          `Invalid 'before' cursor '${query.before}'; expected c-<n> or positive integer`,
          { before: query.before },
        );
      }
      beforeId = parsed;
    }
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;

    if (acl === null) {
      const clauses = [...baseClauses];
      const params = [...baseParams];
      if (beforeId !== undefined) {
        clauses.push("id < ?");
        params.push(beforeId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      // Fetch one extra row to know whether an older page exists without a second COUNT query.
      params.push(limit + 1);
      const rows = await this.#storage.all<{
        id: number;
        at: string;
        actor: string | null;
        kind: ChangeKind;
        message: string | null;
        reverts: number | null;
      }>(
        `SELECT id, at, actor, kind, message, reverts FROM changes ${where} ORDER BY id DESC LIMIT ?`,
        params,
      );
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const conceptsByChange = new Map<number, { id: string; version: number }[]>();
      if (pageRows.length > 0) {
        const placeholders = pageRows.map(() => "?").join(", ");
        const revRows = await this.#storage.all<{
          change_id: number;
          concept_id: string;
          version: number;
        }>(
          `SELECT change_id, concept_id, MAX(version) AS version
           FROM concept_revisions
           WHERE change_id IN (${placeholders})
           GROUP BY change_id, concept_id
           ORDER BY concept_id ASC`,
          pageRows.map((r) => r.id),
        );
        for (const rev of revRows) {
          let list = conceptsByChange.get(rev.change_id);
          if (!list) {
            list = [];
            conceptsByChange.set(rev.change_id, list);
          }
          list.push({ id: rev.concept_id, version: rev.version });
        }
      }
      const changes = pageRows.map((row) => {
        const summary: ChangeSummary = {
          id: formatChangeId(row.id),
          at: row.at,
          kind: row.kind,
        };
        if (row.actor !== null) summary.actor = row.actor;
        if (row.message !== null) summary.message = row.message;
        if (row.reverts !== null) summary.reverts = formatChangeId(row.reverts);
        const touched = conceptsByChange.get(row.id);
        if (touched && touched.length > 0) summary.concepts = touched;
        return summary;
      });
      const last = changes[changes.length - 1];
      if (hasMore && last !== undefined) {
        return { changes, next_cursor: last.id };
      }
      return { changes };
    }

    const eventCtx = await createEventAclContext(this.#storage, acl);
    const batchSize = Math.max(limit * 2, 50);
    let cursorId = beforeId;
    const collected: ChangeSummary[] = [];

    while (collected.length <= limit) {
      const clauses = [...baseClauses];
      const params = [...baseParams];
      if (cursorId !== undefined) {
        clauses.push("id < ?");
        params.push(cursorId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(batchSize);
      const batch = await this.#storage.all<{
        id: number;
        at: string;
        actor: string | null;
        kind: ChangeKind;
        message: string | null;
        reverts: number | null;
      }>(
        `SELECT id, at, actor, kind, message, reverts FROM changes ${where} ORDER BY id DESC LIMIT ?`,
        params,
      );
      if (batch.length === 0) break;

      const classified = await classifyChangesForAcl(
        this.#storage,
        batch.map((r) => r.id),
        acl,
        eventCtx,
      );
      for (const row of batch) {
        const info = classified.get(row.id);
        if (!info?.visible) continue;
        const summary: ChangeSummary = {
          id: formatChangeId(row.id),
          at: row.at,
          kind: row.kind,
        };
        if (row.actor !== null) summary.actor = row.actor;
        if (info.hasHidden) {
          const mixedSummary = summarizeVisibleConcepts(info.visibleConcepts);
          if (mixedSummary !== "") summary.message = mixedSummary;
        } else if (row.message !== null) {
          summary.message = row.message;
        }
        if (row.reverts !== null && (await eventCtx.isChangeVisible(row.reverts))) {
          summary.reverts = formatChangeId(row.reverts);
        }
        if (info.visibleConcepts.length > 0) {
          summary.concepts = info.visibleConcepts.map((c) => ({ id: c.id, version: c.version }));
        }
        collected.push(summary);
        if (collected.length > limit) break;
      }

      if (batch.length < batchSize) break;
      const lastInBatch = batch[batch.length - 1];
      if (!lastInBatch) break;
      cursorId = lastInBatch.id;
    }

    const hasMore = collected.length > limit;
    const changes = hasMore ? collected.slice(0, limit) : collected;
    const last = changes[changes.length - 1];
    if (hasMore && last !== undefined) {
      return { changes, next_cursor: last.id };
    }
    return { changes };
  }

  /** Lists recorded changes, newest first, optionally filtered by actor, kind, or `before` cursor. */
  async listChanges(
    query: ListChangesQuery = {},
    options: { acl?: AclView | null } = {},
  ): Promise<ChangeSummary[]> {
    const page = await this.listChangesPage(query, options);
    return page.changes;
  }

  /** Runs a read-only query against the underlying storage and clock (used by domain services). */
  readOnly<T>(fn: (db: Storage, now: string) => Promise<T>): Promise<T> {
    return fn(this.#storage, this.#clock.now());
  }

  /** Lists concepts with optional folder, type, and status filters. */
  async listConcepts(
    query: ListConceptsQuery = {},
    options: { acl?: AclView | null } = {},
  ): Promise<ConceptListItem[]> {
    const page = await this.listConceptsPaginated(query, options);
    return page.concepts;
  }

  /**
   * Lists concepts with exact server-side total, sorting (`updated | title | reads`),
   * and offset pagination. ACL visibility and redaction are applied before counting,
   * sorting, and slicing.
   */
  async listConceptsPaginated(
    query: RestListConceptsQuery = {},
    options: { acl?: AclView | null } = {},
  ): Promise<PaginatedConceptListOutput> {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (query.status !== undefined) {
      clauses.push("c.status = ?");
      params.push(query.status);
    } else if (!query.include_archived) {
      clauses.push("c.status <> 'archived'");
    }
    if (query.type !== undefined) {
      clauses.push("c.type = ?");
      params.push(query.type);
    }
    if (query.under !== undefined) {
      const prefix = query.under.replace(/\/+$/, "");
      if (prefix !== "") {
        clauses.push("(c.id = ? OR substr(c.id, 1, ?) = ?)");
        params.push(prefix, prefix.length + 1, `${prefix}/`);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 100), 1), 500);
    const offset = Math.max(0, Math.trunc(query.offset ?? 0));
    const sort: ConceptSort = query.sort ?? "updated";
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;

    const orderBySql =
      sort === "title"
        ? "LOWER(COALESCE(NULLIF(c.title, ''), c.id)) ASC, c.id ASC"
        : sort === "reads"
          ? "COALESCE(s.reads, 0) DESC, c.updated_at DESC, c.id ASC"
          : "c.updated_at DESC, c.id ASC";
    const statsJoin = sort === "reads" ? "LEFT JOIN concept_stats s ON s.concept_id = c.id" : "";

    type Row = {
      id: string;
      type: string;
      title: string | null;
      description: string | null;
      tags: string;
      status: ConceptStatus;
      author: string | null;
      version: number;
      updated_at: string;
      reads?: number | null;
    };

    if (acl === null) {
      const countRow = await this.#storage.get<{ cnt: number | string }>(
        `SELECT COUNT(*) AS cnt FROM concepts c ${where}`,
        params,
      );
      const total = Number(countRow?.cnt ?? 0);
      const rows = await this.#storage.all<Row>(
        `SELECT c.id, c.type, c.title, c.description, c.tags, c.status,
                CASE
                  WHEN ch.kind = 'revert' THEN ch.actor
                  ELSE COALESCE(r.content_author, ch.actor, c.author)
                END AS author,
                c.version, c.updated_at
         FROM concepts c
         LEFT JOIN concept_revisions r ON r.concept_id = c.id AND r.version = c.version
         LEFT JOIN changes ch ON ch.id = r.change_id
         ${statsJoin}
         ${where} ORDER BY ${orderBySql} LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      );
      const concepts = rows.map((row) => {
        const item: ConceptListItem = {
          id: row.id,
          type: row.type,
          tags: JSON.parse(row.tags) as string[],
          status: row.status,
          version: row.version,
          updated_at: row.updated_at,
        };
        if (row.title !== null) item.title = row.title;
        if (row.description !== null) item.description = row.description;
        if (row.author !== null) item.author = row.author;
        return item;
      });
      const next_offset = offset + concepts.length < total ? offset + concepts.length : null;
      return { concepts, total, limit, offset, next_offset };
    }

    const visibility = await loadCurrentAclVisibility(this.#storage, acl);
    const bodyRedactor = await loadCurrentAclBodyRedactor(this.#storage, acl, visibility);
    const readsSelect = sort === "reads" ? ", COALESCE(s.reads, 0) AS reads" : "";
    const rows = await this.#storage.all<Row>(
      `SELECT c.id, c.type, c.title, c.description, c.tags, c.status,
              CASE
                WHEN ch.kind = 'revert' THEN ch.actor
                ELSE COALESCE(r.content_author, ch.actor, c.author)
              END AS author,
              c.version, c.updated_at${readsSelect}
       FROM concepts c
       LEFT JOIN concept_revisions r ON r.concept_id = c.id AND r.version = c.version
       LEFT JOIN changes ch ON ch.id = r.change_id
       ${statsJoin}
       ${where}`,
      params,
    );
    const entries: { item: ConceptListItem; reads: number }[] = [];
    for (const row of rows) {
      if (!visibility.canReadId(row.id)) continue;
      const redact = bodyRedactor?.isReadOnlyLive(row.id) ?? false;
      const item: ConceptListItem = {
        id: row.id,
        type: row.type,
        tags: JSON.parse(row.tags) as string[],
        status: row.status,
        version: row.version,
        updated_at: row.updated_at,
      };
      if (row.title !== null) {
        item.title = redact && bodyRedactor ? bodyRedactor.redactText(row.title) : row.title;
      }
      if (row.description !== null) {
        item.description =
          redact && bodyRedactor ? bodyRedactor.redactText(row.description) : row.description;
      }
      if (row.author !== null) item.author = row.author;
      entries.push({ item, reads: Number(row.reads ?? 0) });
    }

    const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    entries.sort((a, b) => {
      if (sort === "title") {
        const aKey = (a.item.title && a.item.title !== "" ? a.item.title : a.item.id).toLowerCase();
        const bKey = (b.item.title && b.item.title !== "" ? b.item.title : b.item.id).toLowerCase();
        return cmpStr(aKey, bKey) || cmpStr(a.item.id, b.item.id);
      }
      if (sort === "reads") {
        if (b.reads !== a.reads) return b.reads - a.reads;
        return cmpStr(b.item.updated_at, a.item.updated_at) || cmpStr(a.item.id, b.item.id);
      }
      return cmpStr(b.item.updated_at, a.item.updated_at) || cmpStr(a.item.id, b.item.id);
    });

    const total = entries.length;
    const concepts = entries.slice(offset, offset + limit).map((e) => e.item);
    const next_offset = offset + concepts.length < total ? offset + concepts.length : null;
    return { concepts, total, limit, offset, next_offset };
  }

  /** Lists recorded events (e.g. task comments and activity), newest first. */
  async listEvents(
    query: ListEventsQuery = {},
    options: { acl?: AclView | null } = {},
  ): Promise<EventItem[]> {
    const baseClauses: string[] = [];
    const baseParams: (string | number)[] = [];
    if (query.concept_id !== undefined) {
      baseClauses.push("concept_id = ?");
      baseParams.push(query.concept_id);
    }
    if (query.kind !== undefined) {
      baseClauses.push("kind = ?");
      baseParams.push(query.kind);
    }
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);
    const acl = hasReadRestrictions(options.acl) ? options.acl : null;

    if (acl === null) {
      const where = baseClauses.length > 0 ? `WHERE ${baseClauses.join(" AND ")}` : "";
      const params = [...baseParams, limit];
      const rows = await this.#storage.all<{
        seq: number;
        at: string;
        actor: string | null;
        kind: string;
        concept_id: string | null;
        payload: string;
      }>(
        `SELECT seq, at, actor, kind, concept_id, payload FROM events ${where} ORDER BY seq DESC LIMIT ?`,
        params,
      );
      return rows.map((row) => {
        const item: EventItem = {
          seq: row.seq,
          at: row.at,
          kind: row.kind,
          payload: JSON.parse(row.payload) as Record<string, unknown>,
        };
        if (row.actor !== null) item.actor = row.actor;
        if (row.concept_id !== null) item.concept_id = row.concept_id;
        return item;
      });
    }

    const eventCtx = await createEventAclContext(this.#storage, acl);
    if (query.concept_id !== undefined && !(await eventCtx.canReadConcept(query.concept_id))) {
      return [];
    }

    const batchSize = Math.max(limit * 2, 50);
    let cursorSeq: number | undefined;
    const out: EventItem[] = [];

    while (out.length < limit) {
      const clauses = [...baseClauses];
      const params = [...baseParams];
      if (cursorSeq !== undefined) {
        clauses.push("seq < ?");
        params.push(cursorSeq);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(batchSize);
      const batch = await this.#storage.all<{
        seq: number;
        at: string;
        actor: string | null;
        kind: string;
        concept_id: string | null;
        payload: string;
      }>(
        `SELECT seq, at, actor, kind, concept_id, payload FROM events ${where} ORDER BY seq DESC LIMIT ?`,
        params,
      );
      if (batch.length === 0) break;

      for (const row of batch) {
        const rawPayload = JSON.parse(row.payload) as Record<string, unknown>;
        const cleanPayload = await eventCtx.sanitizeEventPayload(
          row.kind,
          row.concept_id,
          rawPayload,
        );
        if (cleanPayload === undefined) continue;
        const item: EventItem = {
          seq: row.seq,
          at: row.at,
          kind: row.kind,
          payload: cleanPayload,
        };
        if (row.actor !== null) item.actor = row.actor;
        if (row.concept_id !== null) item.concept_id = row.concept_id;
        out.push(item);
        if (out.length >= limit) break;
      }

      if (batch.length < batchSize) break;
      const lastInBatch = batch[batch.length - 1];
      if (!lastInBatch) break;
      cursorSeq = lastInBatch.seq;
    }

    return out;
  }

  /** Internal helper to set or clear a folder description in `sections` within a transaction. */
  async setSectionDescription(
    path: string,
    description: string,
    actor: string | null = null,
  ): Promise<boolean> {
    const normalized = normalizeSectionPath(path);
    let changed = false;
    // Goes through transact so a real change opens the change row, like any other mutation.
    await this.transact(actor, "write", `describe section ${normalized}`, async (scope) => {
      changed = await scope.setSectionDescription(normalized, description);
    });
    return changed;
  }

  /** Resolves as_of (change id, tag or ISO date) to a change number. */
  resolveAsOf(asOf: string): Promise<number> {
    return resolveAsOf(this.#storage, asOf);
  }
}

async function planWrite(
  tx: Storage,
  input: WriteInput,
  draftOnly: boolean,
  acl: AclView | null,
): Promise<PlannedWrite> {
  const inTasksNamespace = isTasksNamespaceId(input.id);

  if (acl !== null) {
    const idAccess = acl.accessFor(input.id);
    if (idAccess === "none") {
      // D4: prefix-level none runs before existence/version/tasks-namespace checks so
      // hidden existing ids and free ids under a none prefix return identical errors.
      if (input.expected_version !== undefined) {
        throw new LoredeskError("VERSION_CONFLICT", `${input.id} does not exist`, {
          id: input.id,
          current_version: null,
        });
      }
      throw new LoredeskError("NOT_FOUND", `${input.id} does not exist`, { id: input.id });
    }
    if (idAccess === "read") {
      // D4: prefix-level read without write returns FORBIDDEN before existence,
      // VERSION_CONFLICT, or tasks/ INVALID_INPUT.
      throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
        id: input.id,
      });
    }

    const effectiveAccess = await effectiveLiveConceptAccess(tx, acl, input.id);
    if (effectiveAccess === "none") {
      // Reached only when the prefix rule for input.id allows write while D3 hides an
      // existing live task via its project. Return the exact same error as a free id
      // under the same writable prefix.
      if (input.expected_version !== undefined) {
        throw new LoredeskError("VERSION_CONFLICT", `${input.id} does not exist`, {
          id: input.id,
          current_version: null,
        });
      }
      if (inTasksNamespace) {
        throw new LoredeskError(
          "INVALID_INPUT",
          "Cannot create concepts under 'tasks/' via write; use task_create instead",
          { id: input.id },
        );
      }
      throw new LoredeskError("NOT_FOUND", `${input.id} does not exist`, { id: input.id });
    }
    if (effectiveAccess === "read") {
      throw new LoredeskError("FORBIDDEN", `Write access denied for '${input.id}'`, {
        id: input.id,
      });
    }
  }
  const current = await getRow(tx, input.id);
  if (!current && input.expected_version === undefined && inTasksNamespace) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Cannot create concepts under 'tasks/' via write; use task_create instead",
      { id: input.id },
    );
  }
  if (current && input.expected_version !== current.version) {
    throw new LoredeskError(
      "VERSION_CONFLICT",
      input.expected_version === undefined
        ? `${input.id} already exists; pass expected_version to update it`
        : `${input.id} is at version ${current.version}, not ${input.expected_version}`,
      { id: input.id, current_version: current.version },
    );
  }
  if (!current && input.expected_version !== undefined) {
    // ASSUMPTION: updating a concept that does not exist (never created or deleted)
    // is a conflict, not an implicit create: the caller's view is stale.
    throw new LoredeskError("VERSION_CONFLICT", `${input.id} does not exist`, {
      id: input.id,
      current_version: null,
    });
  }
  const previous = current ? await loadState(tx, current) : undefined;
  const status = input.status ?? previous?.status ?? (draftOnly ? "draft" : "published");
  if (draftOnly && status === "published") {
    throw new LoredeskError("FORBIDDEN", "Agents may only write drafts in draft-only mode", {
      id: input.id,
      status,
    });
  }
  if (draftOnly && status === "archived" && previous?.status === "published") {
    throw new LoredeskError(
      "FORBIDDEN",
      "Agents may not archive a published concept in draft-only mode",
      { id: input.id, status },
    );
  }
  if (draftOnly && status === "archived" && previous === undefined) {
    throw new LoredeskError(
      "FORBIDDEN",
      "Agents may not create an archived concept in draft-only mode",
      { id: input.id, status },
    );
  }
  // ASSUMPTION: on update, omitted optional fields keep their current values
  // (patch semantics); type and body are always given. New concepts are published
  // unless agentWrites is 'draft' and the caller is an agent.
  const next: ConceptState = {
    type: input.type,
    tags: input.tags ?? previous?.tags ?? [],
    extra: input.extra ?? previous?.extra ?? {},
    status,
    body: input.body,
  };
  for (const key of ["title", "description", "resource"] as const) {
    const value = input[key] ?? previous?.[key];
    if (value !== undefined) next[key] = value;
  }
  if (previous?.timestamp !== undefined) next.timestamp = previous.timestamp;
  // ASSUMPTION: write() edits knowledge fields only; task and project fields are kept.
  if (previous?.project !== undefined) next.project = previous.project;
  if (previous?.task !== undefined) next.task = previous.task;
  return { input, current, next, noop: previous !== undefined && sameState(previous, next) };
}

export function frontmatterChanges(a: ConceptState | null, b: ConceptState | null): FieldChange[] {
  const changes: FieldChange[] = [];
  const push = (field: string, from: unknown, to: unknown) => {
    if (JSON.stringify(from) === JSON.stringify(to)) return;
    const change: FieldChange = { field };
    if (from !== undefined) change.from = from;
    if (to !== undefined) change.to = to;
    changes.push(change);
  };
  for (const field of [
    "type",
    "title",
    "description",
    "resource",
    "timestamp",
    "tags",
    "status",
  ] as const) {
    push(field, a?.[field], b?.[field]);
  }
  const keys = uniqueInOrder([...Object.keys(a?.extra ?? {}), ...Object.keys(b?.extra ?? {})]);
  for (const key of keys) push(`extra.${key}`, a?.extra[key], b?.extra[key]);
  return changes;
}

async function getRow(db: Storage, id: string): Promise<ConceptRow | undefined> {
  return db.get<ConceptRow>("SELECT * FROM concepts WHERE id = ?", [id]);
}

/** Current state of a concept row, including its task and project fields. */
export async function loadState(db: Storage, row: ConceptRow): Promise<ConceptState> {
  return { ...stateFromRow(row), ...(await loadStructured(db, row.id, row.version)) };
}

/** Historical task fields: ready and child roll-up judged as of the same change. */
async function historicalTaskFields(
  db: Storage,
  id: string,
  task: NonNullable<ConceptState["task"]>,
  changeId: number,
  allConcepts: readonly HistoricalConcept[],
  visibility?: AclVisibility,
): Promise<TaskFields> {
  let ready = true;
  for (const dep of task.depends_on) {
    const past = await conceptAt(db, dep, changeId);
    const state = past?.state.task?.state;
    if (state !== undefined && !isFinished(state)) ready = false;
  }
  // ASSUMPTION: leases are operational and not versioned, so as_of reads show none.
  let fields: TaskFields;
  if (!visibility) {
    fields = { ...task, ready };
  } else {
    fields = {
      kind: task.kind,
      state: task.state,
      created_by: task.created_by,
      depends_on: task.depends_on.filter((dep) => visibility.canReadId(dep)),
      priority: task.priority,
      refs: visibility.filterTaskRefs(task.refs, id),
      ready,
    };
    if (task.assignee !== undefined) fields.assignee = task.assignee;
    if (task.project !== undefined && visibility.canReadId(task.project)) {
      fields.project = task.project;
    }
    if (task.parent !== undefined && visibility.canReadId(task.parent)) {
      fields.parent = task.parent;
    }
    if (task.blocks !== undefined && visibility.canReadId(task.blocks)) {
      fields.blocks = task.blocks;
    }
    if (task.due !== undefined) fields.due = task.due;
    if (task.remind_at !== undefined) fields.remind_at = task.remind_at;
    if (task.recur !== undefined) fields.recur = task.recur;
    if (task.result !== undefined) fields.result = task.result;
    if (task.proposed_closure !== undefined) {
      fields.proposed_closure = task.proposed_closure;
    }
  }
  const childStates: TaskStateName[] = [];
  for (const c of allConcepts) {
    if (c.state.task?.parent === id) childStates.push(c.state.task.state);
  }
  const rollup = computeTaskRollup(childStates);
  if (rollup) fields.children = rollup;
  return fields;
}

/** README read: current state, or as_of a change, tag or date. */
export async function readConcepts(
  db: Storage,
  input: ReadInput,
  now: string,
  onRead?: (ids: readonly string[], now: string) => void | Promise<void>,
  aclInput?: AclView | null,
): Promise<ReadResult> {
  const acl = hasReadRestrictions(aclInput) ? aclInput : null;
  const ids = uniqueInOrder(input.ids);
  const concepts: Concept[] = [];
  const missing: string[] = [];
  if (input.as_of !== undefined) {
    // Historical as_of reads do not increment concept_stats read counters.
    const changeId = await resolveAsOf(db, input.as_of);
    let rawSnapshot: HistoricalConcept[] | undefined;
    let visibleSnapshot: HistoricalConcept[] | undefined;
    let historicalVisibility: AclVisibility | undefined;
    const allRawAt = async () => {
      rawSnapshot ??= await conceptsAt(db, changeId);
      return rawSnapshot;
    };
    const allVisibleAt = async () => {
      if (visibleSnapshot === undefined) {
        const raw = await allRawAt();
        visibleSnapshot = acl ? raw.filter((c) => canReadConceptState(acl, c.id, c.state)) : raw;
      }
      return visibleSnapshot;
    };
    const getHistoricalVisibility = async (): Promise<AclVisibility | undefined> => {
      if (!acl) return undefined;
      historicalVisibility ??= createHistoricalAclVisibility(acl, await allRawAt());
      return historicalVisibility;
    };
    let historicalBodyRedactor: AclBodyRedactor | undefined;
    let bodyRedactionChecked = false;
    const getHistoricalBodyRedactor = async (): Promise<AclBodyRedactor | undefined> => {
      if (bodyRedactionChecked) return historicalBodyRedactor;
      bodyRedactionChecked = true;
      if (!hasReadOnlyAndHiddenRules(acl)) return undefined;
      if (!(await loadAclBodyRedaction(db))) return undefined;
      historicalBodyRedactor = await loadHistoricalAclBodyRedactor(
        db,
        acl,
        await allRawAt(),
        changeId,
      );
      return historicalBodyRedactor;
    };
    let backlinks: Map<string, Set<string>> | undefined;
    if (input.with_backlinks) {
      backlinks = new Map();
      const vis = await getHistoricalVisibility();
      for (const c of await allVisibleAt()) {
        for (const link of extractLinksWithUrls(c.state.body, c.id)) {
          if (vis && (!vis.canReadTargetRef(link.dst) || vis.isHiddenLinkUrl(link.url, c.id))) {
            continue;
          }
          let set = backlinks.get(link.dst);
          if (!set) {
            set = new Set();
            backlinks.set(link.dst, set);
          }
          set.add(c.id);
        }
      }
    }
    for (const id of ids) {
      if (acl && !acl.canRead(id)) {
        missing.push(id);
        continue;
      }
      const found = await conceptAt(db, id, changeId);
      if (!found || (acl && !canReadConceptState(acl, id, found.state))) {
        missing.push(id);
        continue;
      }
      let outLinks: string[];
      if (!acl) {
        outLinks = uniqueInOrder(extractLinks(found.state.body, id).map((l) => l.dst));
      } else {
        const rawBodyLinks = extractLinksWithUrls(found.state.body, id);
        if (rawBodyLinks.length === 0) {
          outLinks = [];
        } else {
          const vis = await getHistoricalVisibility();
          outLinks = uniqueInOrder(
            rawBodyLinks
              .filter(
                (l) => !vis || (vis.canReadTargetRef(l.dst) && !vis.isHiddenLinkUrl(l.url, id)),
              )
              .map((l) => l.dst),
          );
        }
      }
      let exposedState = found.state;
      if (
        acl !== null &&
        hasReadOnlyAndHiddenRules(acl) &&
        effectiveConceptStateAccess(acl, id, found.state) === "read"
      ) {
        const bodyRedactor = await getHistoricalBodyRedactor();
        if (bodyRedactor) {
          exposedState = bodyRedactor.redactStateIfReadOnly(id, found.state);
        }
      }
      const concept = conceptFromState(
        id,
        exposedState,
        { author: found.author, version: found.version, updated_at: found.at },
        outLinks,
      );
      if (exposedState.task) {
        concept.task = await historicalTaskFields(
          db,
          id,
          exposedState.task,
          changeId,
          await allVisibleAt(),
          await getHistoricalVisibility(),
        );
      }
      if (backlinks) concept.backlinks = [...(backlinks.get(id) ?? [])].sort();
      concepts.push(concept);
    }
    return { concepts, missing };
  }

  const visibility = acl ? await loadCurrentAclVisibility(db, acl) : undefined;
  const bodyRedactor = acl ? await loadCurrentAclBodyRedactor(db, acl, visibility) : undefined;
  for (const id of ids) {
    if (visibility && !visibility.canReadId(id)) {
      missing.push(id);
      continue;
    }
    const row = await getRow(db, id);
    if (!row) {
      missing.push(id);
      continue;
    }
    const state = await loadState(db, row);
    if (acl && !canReadConceptState(acl, id, state)) {
      missing.push(id);
      continue;
    }
    const ordCol = linksOrderColumn(db.dialect);
    const links = await db.all<{ dst: string }>(
      `SELECT dst FROM links WHERE src = ? ORDER BY ${ordCol}`,
      [id],
    );
    let outLinks: string[];
    if (!visibility) {
      outLinks = uniqueInOrder(links.map((l) => l.dst));
    } else {
      const bodyLinks = extractLinksWithUrls(state.body, id);
      const bodyAllDsts = new Set(bodyLinks.map((l) => l.dst));
      const bodyVisibleDsts = new Set(
        bodyLinks
          .filter(
            (l) => visibility.canReadTargetRef(l.dst) && !visibility.isHiddenLinkUrl(l.url, id),
          )
          .map((l) => l.dst),
      );
      outLinks = uniqueInOrder(
        links
          .map((l) => l.dst)
          .filter((dst) =>
            bodyAllDsts.has(dst)
              ? bodyVisibleDsts.has(dst)
              : visibility.canReadTargetRef(dst) && !visibility.isHiddenLinkUrl(`/${dst}`, id),
          ),
      );
    }
    const author = await readAuthorOfRevision(db, id, row.version, row.author);
    const exposedState = bodyRedactor ? bodyRedactor.redactStateIfReadOnly(id, state) : state;
    const concept = conceptFromState(
      id,
      exposedState,
      { author, version: row.version, updated_at: row.updated_at },
      outLinks,
    );
    if (exposedState.task) {
      concept.task = await currentTaskFields(db, id, exposedState.task, now, visibility);
    }
    if (input.with_backlinks) {
      const back = await db.all<{ src: string }>(
        `SELECT src
         FROM links
         WHERE dst = ?
         GROUP BY src
         ORDER BY MAX(COALESCE(weight, ?)) DESC, src ASC`,
        [id, DEFAULT_LINK_WEIGHT],
      );
      concept.backlinks = visibility
        ? back.map((b) => b.src).filter((src) => visibility.canReadId(src))
        : back.map((b) => b.src);
    }
    concepts.push(concept);
  }
  if (concepts.length > 0) {
    // Current-state reads update operational counters (missing/NOT_FOUND ids excluded);
    // reads never create changes, revisions, or events, and never fail due to counter writes.
    const readIds = concepts.map((c) => c.id);
    if (onRead) {
      await onRead(readIds, now);
    } else {
      await recordReadsBestEffort(db, readIds, now);
    }
  }
  return { concepts, missing };
}

async function recordReadStatsBatch(
  db: Storage,
  entries: readonly (readonly [string, PendingReadStat])[],
  includeReadsSinceSleep: () => boolean = () => true,
): Promise<void> {
  if (entries.length === 0) return;
  await db.transaction(async (tx) => {
    for (let i = 0; i < entries.length; i += READ_STATS_BATCH_SIZE) {
      const chunk = entries.slice(i, i + READ_STATS_BATCH_SIZE);
      const countSleepReads = includeReadsSinceSleep();
      const values = chunk.map(() => "(?, CAST(? AS BIGINT), CAST(? AS BIGINT), ?)").join(", ");
      const params: (string | number)[] = [];
      for (const [id, stat] of chunk) {
        params.push(id, stat.reads, countSleepReads ? stat.readsSinceSleep : 0, stat.lastReadAt);
      }
      // Join against live concepts so a concept deleted before flush does not fail FK checks.
      await tx.run(
        `WITH batch(concept_id, reads_delta, sleep_delta, last_read_at) AS (VALUES ${values})
         INSERT INTO concept_stats (concept_id, reads, reads_since_sleep, last_read_at)
         SELECT b.concept_id, b.reads_delta, b.sleep_delta, b.last_read_at
         FROM batch b
         JOIN concepts c ON c.id = b.concept_id
         WHERE true
         ON CONFLICT(concept_id) DO UPDATE SET
           reads = concept_stats.reads + excluded.reads,
           reads_since_sleep = concept_stats.reads_since_sleep + excluded.reads_since_sleep,
           last_read_at = CASE
             WHEN concept_stats.last_read_at IS NULL OR excluded.last_read_at > concept_stats.last_read_at
             THEN excluded.last_read_at
             ELSE concept_stats.last_read_at
           END`,
        params,
      );
    }
  });
}

async function recordReadsBestEffort(
  db: Storage,
  ids: readonly string[],
  now: string,
): Promise<void> {
  try {
    const entries: [string, PendingReadStat][] = ids.map((id) => [
      id,
      { reads: 1, readsSinceSleep: 1, lastReadAt: now },
    ]);
    await recordReadStatsBatch(db, entries);
  } catch (error) {
    warnReadStatsFailureOnce(error);
  }
}

/**
 * Persists non-default link weight/kind for `src` into `link_meta` before links are removed
 * or a concept is deleted, and clears stale entries when a live link was reset to defaults.
 */
async function snapshotLinkMeta(
  tx: Storage,
  src: string,
  existingRows: readonly Pick<ExistingLinkRow, "dst" | "weight" | "kind">[],
): Promise<void> {
  if (existingRows.length === 0) return;
  const byDst = new Map<string, { weight: number; kind: string | null; nonDefault: boolean }>();
  for (const row of existingRows) {
    const isNonDefault = row.weight !== DEFAULT_LINK_WEIGHT || row.kind !== null;
    const prev = byDst.get(row.dst);
    if (!prev) {
      byDst.set(row.dst, { weight: row.weight, kind: row.kind, nonDefault: isNonDefault });
    } else if (isNonDefault) {
      if (!prev.nonDefault || row.weight > prev.weight) prev.weight = row.weight;
      if (prev.kind === null && row.kind !== null) prev.kind = row.kind;
      prev.nonDefault = true;
    }
  }
  for (const [dst, meta] of byDst) {
    if (meta.nonDefault) {
      await tx.run(
        `INSERT INTO link_meta (src, dst, weight, kind) VALUES (?, ?, ?, ?)
         ON CONFLICT(src, dst) DO UPDATE SET weight = excluded.weight, kind = excluded.kind`,
        [src, dst, meta.weight, meta.kind],
      );
    } else {
      await tx.run("DELETE FROM link_meta WHERE src = ? AND dst = ?", [src, dst]);
    }
  }
}

/**
 * Diff-updates `links` for `src`: unchanged rows keep their weight/kind untouched,
 * disappeared links are deleted after snapshotting metadata into `link_meta`, and newly
 * added/restored links inherit saved metadata from `link_meta` (or defaults).
 */
async function syncLinks(
  tx: Storage,
  src: string,
  nextLinks: readonly ExtractedLink[],
): Promise<void> {
  const ordCol = linksOrderColumn(tx.dialect);
  const existing = await tx.all<ExistingLinkRow>(
    `SELECT ${ordCol} AS ord, dst, label, weight, kind FROM links WHERE src = ? ORDER BY ${ordCol}`,
    [src],
  );
  await snapshotLinkMeta(tx, src, existing);

  const nextKeys = new Set(nextLinks.map((l) => `${l.dst}\0${l.label ?? ""}`));
  const existingKeys = new Set<string>();
  for (const row of existing) {
    // Treat NULL and "" as the same label so existing NULL-label rows stay untouched.
    const key = `${row.dst}\0${row.label ?? ""}`;
    if (nextKeys.has(key) && !existingKeys.has(key)) {
      existingKeys.add(key);
    } else {
      await tx.run(`DELETE FROM links WHERE ${ordCol} = ?`, [row.ord]);
    }
  }

  const toInsert = nextLinks.filter((l) => !existingKeys.has(`${l.dst}\0${l.label ?? ""}`));
  if (toInsert.length === 0) return;

  const savedRows = await tx.all<{ dst: string; weight: number; kind: string | null }>(
    "SELECT dst, weight, kind FROM link_meta WHERE src = ?",
    [src],
  );
  const metaByDst = new Map(savedRows.map((r) => [r.dst, r]));

  for (const link of toInsert) {
    const label = link.label ?? "";
    const saved = metaByDst.get(link.dst);
    if (saved) {
      await tx.run(
        "INSERT INTO links (src, dst, label, weight, kind) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
        [src, link.dst, label, saved.weight, saved.kind],
      );
    } else {
      await tx.run("INSERT INTO links (src, dst, label) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", [
        src,
        link.dst,
        label,
      ]);
    }
  }
}

/** Recomputes `concept_stats.cited_by_tasks` for existing concepts affected by a task write. */
async function refreshCitedByTasks(tx: Storage, targetIds: Iterable<string>): Promise<void> {
  for (const targetId of uniqueInOrder(targetIds)) {
    await tx.run(
      `INSERT INTO concept_stats (concept_id, cited_by_tasks)
       SELECT c.id, (
         SELECT COUNT(DISTINCT l.src)
         FROM links l
         JOIN tasks t ON t.concept_id = l.src
         WHERE l.dst = c.id AND l.src <> c.id
       )
       FROM concepts c
       WHERE c.id = ?
       ON CONFLICT(concept_id) DO UPDATE SET
         cited_by_tasks = excluded.cited_by_tasks`,
      [targetId],
    );
  }
}

export async function openChange(
  tx: Storage,
  clock: Clock,
  actor: string | null,
  kind: ChangeKind,
  message: string | null,
  reverts: number | null,
): Promise<ChangeContext> {
  const at = clock.now();
  if (actor !== null) await ensureActor(tx, actor, at);
  const { lastInsertRowid } = await tx.run(
    "INSERT INTO changes (at, actor, kind, message, reverts) VALUES (?, ?, ?, ?, ?)",
    [at, actor, kind, message, reverts],
  );
  return { id: lastInsertRowid, actor, at, kind };
}

async function appendEvent(
  tx: Storage,
  change: ChangeContext,
  kind: string,
  conceptId: string | null,
  payload: Record<string, unknown>,
  emittedEvents?: EventItem[],
): Promise<EventItem> {
  let leaseOwner: string | null = null;
  if (conceptId !== null && kind.startsWith("task.")) {
    const task = await tx.get<Pick<TaskRow, "state" | "lease_owner" | "lease_until">>(
      "SELECT state, lease_owner, lease_until FROM tasks WHERE concept_id = ?",
      [conceptId],
    );
    if (task && leaseLive(task, change.at) && task.lease_owner !== null) {
      leaseOwner = task.lease_owner;
    }
  }
  const inserted = await tx.get<{ seq: number }>(
    "INSERT INTO events (at, actor, kind, concept_id, payload, lease_owner) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq",
    [change.at, change.actor, kind, conceptId, JSON.stringify(payload), leaseOwner],
  );
  if (inserted === undefined) {
    throw new Error("INSERT INTO events RETURNING seq returned no row");
  }
  const item: EventItem = {
    seq: Number(inserted.seq),
    at: change.at,
    kind,
    payload: { ...payload },
  };
  if (change.actor !== null) item.actor = change.actor;
  if (conceptId !== null) item.concept_id = conceptId;
  emittedEvents?.push(item);
  return item;
}

async function emitReadyEvents(
  tx: Storage,
  change: ChangeContext,
  transitions: readonly ReadyTransition[],
  emittedEvents?: EventItem[],
): Promise<void> {
  const seen = new Set<string>();
  for (const t of transitions) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    const row = await tx.get<{ ready: number; state: TaskStateName }>(
      "SELECT ready, state FROM tasks WHERE concept_id = ?",
      [t.id],
    );
    if (row?.ready !== 1 || isFinished(row.state)) continue;
    const payload: Record<string, unknown> = { title: t.title };
    if (t.by !== undefined) payload.by = t.by;
    await appendEvent(tx, change, "task.ready", t.id, payload, emittedEvents);
  }
}

/**
 * Writes one concept state (or a tombstone) inside an open change: revision,
 * concepts row, links, FTS and events. Returns the new version.
 */

const SLEEP_PROPOSAL_TYPE = "SleepProposal";

/**
 * #016: SleepProposal concepts and their `extra.proposal` lifecycle metadata are owned by
 * the sleep pipeline. Ordinary writes (`write`, `task`) may not create a SleepProposal,
 * turn another concept into one, modify or delete an existing one, or squat an id that a
 * sleep proposal used before (which would otherwise let a later revert resurrect forged
 * metadata). Sleep transactions record provenance in `sleep_proposal_origins`; bundle
 * imports (admin-only over REST, local via CLI) may restore proposals and record them too.
 */
async function guardSleepProposalIntegrity(
  tx: Storage,
  change: ChangeContext,
  id: string,
  next: ConceptState | null,
  current: ConceptRow | undefined,
): Promise<void> {
  const kind = change.kind;
  const touchesProposal =
    next?.type === SLEEP_PROPOSAL_TYPE || current?.type === SLEEP_PROPOSAL_TYPE;
  if (kind === "sleep" || kind === "import") {
    if (
      next?.type === SLEEP_PROPOSAL_TYPE &&
      (current === undefined || current.type !== SLEEP_PROPOSAL_TYPE)
    ) {
      await tx.run(
        "INSERT INTO sleep_proposal_origins (concept_id) VALUES (?) ON CONFLICT DO NOTHING",
        [id],
      );
    }
    return;
  }
  if (kind === "revert") return;
  if (touchesProposal) {
    throw new LoredeskError(
      "FORBIDDEN",
      `SleepProposal concepts are managed by the sleep pipeline; '${id}' cannot be written or deleted directly`,
      { id, type: SLEEP_PROPOSAL_TYPE },
    );
  }
  if (current === undefined && next !== null) {
    const reserved = await tx.get<{ concept_id: string }>(
      "SELECT concept_id FROM sleep_proposal_origins WHERE concept_id = ?",
      [id],
    );
    if (reserved) {
      throw new LoredeskError(
        "FORBIDDEN",
        `'${id}' is reserved for a sleep proposal and cannot be recreated by a regular write`,
        { id },
      );
    }
  }
}

export async function putConcept(
  tx: Storage,
  change: ChangeContext,
  id: string,
  next: ConceptState | null,
  current: ConceptRow | undefined,
  options: PutOptions = {},
  readyQueue?: ReadyTransition[],
  emittedEvents?: EventItem[],
): Promise<number> {
  await guardSleepProposalIntegrity(tx, change, id, next, current);

  let version: number;
  if (current) version = current.version + 1;
  else {
    const max = await tx.get<{ v: number | null }>(
      "SELECT MAX(version) AS v FROM concept_revisions WHERE concept_id = ?",
      [id],
    );
    version = (max?.v ?? 0) + 1;
  }
  const contentAuthor = options.contentAuthor !== undefined ? options.contentAuthor : change.actor;
  await appendRevision(tx, id, version, change.id, next, current?.body, contentAuthor);

  const wasTask =
    current !== undefined &&
    (await tx.get("SELECT 1 AS x FROM tasks WHERE concept_id = ?", [id])) !== undefined;
  const oldTaskTargets = wasTask
    ? new Set(
        (
          await tx.all<{ dst: string }>(
            "SELECT DISTINCT dst FROM links WHERE src = ? AND dst <> ?",
            [id, id],
          )
        ).map((r) => r.dst),
      )
    : new Set<string>();

  if (next === null) {
    const existingLinks = await tx.all<ExistingLinkRow>(
      "SELECT dst, label, weight, kind FROM links WHERE src = ?",
      [id],
    );
    await snapshotLinkMeta(tx, id, existingLinks);
    const dependents = await loadDependents(tx, id);
    // Clear sleep dream-journal FK references before tombstoning (e.g. when reverting a sleep change).
    await tx.run("UPDATE sleeps SET report_id = NULL WHERE report_id = ?", [id]);
    await tx.run("DELETE FROM concepts WHERE id = ?", [id]); // links, tasks, task_deps, concept_stats cascade
    await tx.run("DELETE FROM concept_vectors WHERE concept_id = ?", [id]);
    if (wasTask) await clearTaskTimeMarkers(tx, id);
    await indexConcept(tx, id, null);
    if (oldTaskTargets.size > 0) await refreshCitedByTasks(tx, oldTaskTargets);
    const becameReady = await refreshTaskReady(tx, dependents, id);
    // ASSUMPTION: README has no concept.deleted event; a delete is concept.written with deleted: true.
    await appendEvent(
      tx,
      change,
      "concept.written",
      id,
      {
        change: formatChangeId(change.id),
        version,
        deleted: true,
      },
      emittedEvents,
    );
    if (readyQueue) readyQueue.push(...becameReady);
    else if (becameReady.length > 0) await emitReadyEvents(tx, change, becameReady, emittedEvents);
    return version;
  }

  await tx.run(
    `INSERT INTO concepts (id, type, title, description, resource, tags, timestamp, extra, body,
       status, author, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET type = excluded.type, title = excluded.title,
       description = excluded.description, resource = excluded.resource, tags = excluded.tags,
       timestamp = excluded.timestamp, extra = excluded.extra, body = excluded.body,
       status = excluded.status, author = excluded.author, version = excluded.version,
       updated_at = excluded.updated_at`,
    [
      id,
      next.type,
      next.title ?? null,
      next.description ?? null,
      next.resource ?? null,
      JSON.stringify(next.tags),
      next.timestamp ?? null,
      JSON.stringify(next.extra),
      next.body,
      next.status,
      change.actor,
      version,
      change.at,
      change.at,
    ],
  );
  await tx.run("INSERT INTO concept_stats (concept_id) VALUES (?) ON CONFLICT DO NOTHING", [id]);

  const extractedLinks = extractLinks(next.body, id);
  await syncLinks(tx, id, extractedLinks);
  await indexConcept(tx, id, next);
  await syncProject(tx, id, next.project, change.at);
  const becameReady = await syncTask(tx, id, next.task, options.lease, change.at);

  const isTask = next.task !== undefined;
  const affectedCited = new Set<string>();
  if (wasTask || isTask) {
    const newTaskTargets = isTask
      ? new Set(extractedLinks.map((l) => l.dst).filter((dst) => dst !== id))
      : new Set<string>();
    if (wasTask !== isTask) {
      for (const dst of oldTaskTargets) affectedCited.add(dst);
      for (const dst of newTaskTargets) affectedCited.add(dst);
    } else {
      for (const dst of oldTaskTargets) {
        if (!newTaskTargets.has(dst)) affectedCited.add(dst);
      }
      for (const dst of newTaskTargets) {
        if (!oldTaskTargets.has(dst)) affectedCited.add(dst);
      }
    }
  }
  if (current === undefined) {
    // A newly created or restored concept may already be linked by existing tasks.
    affectedCited.add(id);
  }
  if (affectedCited.size > 0) await refreshCitedByTasks(tx, affectedCited);

  await appendEvent(
    tx,
    change,
    "concept.written",
    id,
    {
      change: formatChangeId(change.id),
      version,
      status: next.status,
    },
    emittedEvents,
  );
  if (current && current.status !== next.status) {
    await appendEvent(
      tx,
      change,
      "concept.status_changed",
      id,
      {
        change: formatChangeId(change.id),
        from: current.status,
        to: next.status,
      },
      emittedEvents,
    );
  }
  if (readyQueue) readyQueue.push(...becameReady);
  else if (becameReady.length > 0) await emitReadyEvents(tx, change, becameReady, emittedEvents);
  return version;
}

async function brokenLinks(
  tx: Storage,
  id: string,
  body: string,
  visibility?: AclVisibility,
): Promise<string[]> {
  if (!visibility) {
    const ordCol = linksOrderColumn(tx.dialect);
    const rows = await tx.all<{ dst: string }>(
      `SELECT l.dst FROM links l LEFT JOIN concepts c ON c.id = l.dst
       WHERE l.src = ? AND c.id IS NULL GROUP BY l.dst ORDER BY MIN(l.${ordCol})`,
      [id],
    );
    return rows.map((r) => r.dst);
  }
  const orderedDsts = uniqueInOrder(extractLinks(body, id).map((l) => l.dst));
  if (orderedDsts.length === 0) return [];
  const placeholders = orderedDsts.map(() => "?").join(", ");
  const existing = await tx.all<{ id: string }>(
    `SELECT id FROM concepts WHERE id IN (${placeholders})`,
    orderedDsts,
  );
  const existingSet = new Set(existing.map((r) => r.id));
  return orderedDsts.filter((dst) => !existingSet.has(dst) || !visibility.canReadId(dst));
}
