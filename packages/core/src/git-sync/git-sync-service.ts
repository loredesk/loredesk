import { type Clock, systemClock } from "../clock.js";
import type {
  GitSyncConfigInput,
  GitSyncConfigSummary,
  GitSyncRunResult,
  GitSyncStatusKind,
} from "../contracts/git-sync.js";
import { isLoredeskError, LoredeskError } from "../errors.js";
import { parseActorId } from "../ids.js";
import type { Storage } from "../storage/types.js";
import type { GitRunner } from "./git-runner.js";
import { type GitSyncMirrorConfig, syncOkfToGit } from "./mirror.js";
import {
  redactGitCredentials,
  validateCommitMessage,
  validateGitAuthor,
  validateGitBranch,
  validateGitRemoteUrl,
  validateGitSubdir,
} from "./validation.js";

export const DEFAULT_GIT_SYNC_CONFIG_ID = "default";
export const DEFAULT_GIT_SYNC_BRANCH = "main";
export const DEFAULT_GIT_SYNC_AUTHOR_NAME = "Loredesk";
export const DEFAULT_GIT_SYNC_AUTHOR_EMAIL = "loredesk@local";
export const DEFAULT_GIT_SYNC_COMMIT_MESSAGE = "chore(okf): sync knowledge bundle";

const PUBLISH_TRIGGER_EVENT_KINDS = new Set([
  "concept.written",
  "concept.status_changed",
  "change.reverted",
  "sleep.committed",
  "sleep.proposal.approved",
  "sleep.proposal.reverted",
]);

interface GitSyncConfigRow {
  id: string;
  enabled: number;
  remote_url: string;
  branch: string;
  subdir: string;
  include_drafts: number;
  commit_author_name: string;
  commit_author_email: string;
  commit_message: string;
  auth_token: string | null;
  allow_local_remote: number;
  last_event_seq: number;
  last_sync_at: string | null;
  last_sync_status: string | null;
  last_commit_sha: string | null;
  last_error: string | null;
  consecutive_failures: number;
  updated_at: string;
  updated_by: string | null;
}

interface EventScanRow {
  seq: number;
  kind: string;
  payload: string;
}

export interface GitSyncServiceOptions {
  storage: Storage;
  clock?: Clock;
  /** Permit loopback/private HTTPS or SSH remotes (default false). */
  allowPrivate?: boolean;
  /** Permit local filesystem / file:// remotes even when config flag is false (default false). */
  allowLocalRemote?: boolean;
  /** Optional injected Git runner for tests. */
  gitRunner?: GitRunner;
  /** Per-git-command timeout in ms (default 60_000). */
  timeoutMs?: number;
}

export interface GitSyncPendingCheck {
  pending: boolean;
  maxSeq: number;
}

export interface GitSyncNowOptions {
  /** Optional acting actor; when provided must be a `human:*` actor. */
  actor?: string;
  /** When true, only executes git sync if enabled and publish-affecting events are pending. */
  onlyIfPending?: boolean;
}

function parseOptionalBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  throw new LoredeskError(
    "INVALID_INPUT",
    `Invalid boolean environment value '${raw}' (expected 1/true or 0/false)`,
  );
}

function assertHumanActor(actor: string): void {
  const parsed = parseActorId(actor);
  if (parsed.kind !== "human") {
    throw new LoredeskError("FORBIDDEN", "Only human actors may manage Git sync", { actor });
  }
}

function parseStatusKind(raw: string | null): GitSyncStatusKind | null {
  if (raw === "ok" || raw === "noop" || raw === "error") return raw;
  return null;
}

function rowToSummary(row: GitSyncConfigRow | undefined): GitSyncConfigSummary {
  if (!row) {
    return {
      enabled: false,
      remote_url: "",
      branch: DEFAULT_GIT_SYNC_BRANCH,
      subdir: "",
      include_drafts: false,
      commit_author_name: DEFAULT_GIT_SYNC_AUTHOR_NAME,
      commit_author_email: DEFAULT_GIT_SYNC_AUTHOR_EMAIL,
      commit_message: DEFAULT_GIT_SYNC_COMMIT_MESSAGE,
      has_auth_token: false,
      allow_local_remote: false,
      last_event_seq: 0,
      last_sync_at: null,
      last_sync_status: null,
      last_commit_sha: null,
      last_error: null,
      consecutive_failures: 0,
      updated_at: "",
      updated_by: null,
    };
  }
  return {
    enabled: Number(row.enabled) === 1,
    remote_url: row.remote_url,
    branch: row.branch,
    subdir: row.subdir,
    include_drafts: Number(row.include_drafts) === 1,
    commit_author_name: row.commit_author_name,
    commit_author_email: row.commit_author_email,
    commit_message: row.commit_message,
    has_auth_token: typeof row.auth_token === "string" && row.auth_token.length > 0,
    allow_local_remote: Number(row.allow_local_remote) === 1,
    last_event_seq: Number(row.last_event_seq ?? 0),
    last_sync_at: row.last_sync_at,
    last_sync_status: parseStatusKind(row.last_sync_status),
    last_commit_sha: row.last_commit_sha,
    last_error: row.last_error,
    consecutive_failures: Number(row.consecutive_failures ?? 0),
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed payload JSON
  }
  return {};
}

/**
 * Returns true if the given event kind can affect the mirrored OKF bundle.
 */
export function isGitSyncCandidateEventKind(kind: string): boolean {
  return PUBLISH_TRIGGER_EVENT_KINDS.has(kind);
}

/**
 * Determines whether a persisted event row affects the mirrored OKF bundle given `includeDrafts`.
 */
export function isGitSyncPublishTriggerEvent(
  kind: string,
  payload: Record<string, unknown>,
  includeDrafts: boolean,
): boolean {
  if (!PUBLISH_TRIGGER_EVENT_KINDS.has(kind)) return false;
  if (kind === "concept.written") {
    if (includeDrafts) return true;
    return payload.status !== "draft";
  }
  if (kind === "concept.status_changed") {
    if (includeDrafts) return true;
    return payload.to === "published" || payload.from === "published";
  }
  return true;
}

/**
 * Manages Git sync configuration, publish-event tracking, and serialized/coalesced OKF mirroring.
 */
export class GitSyncService {
  readonly #storage: Storage;
  readonly #clock: Clock;
  #allowPrivate: boolean;
  #allowLocalRemote: boolean;
  readonly #gitRunner: GitRunner | undefined;
  readonly #timeoutMs: number | undefined;

  #activeSync: Promise<GitSyncRunResult> | null = null;
  #queuedSync: Promise<GitSyncRunResult> | null = null;
  #queuedForce = false;

  constructor(options: GitSyncServiceOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock ?? systemClock;
    this.#allowPrivate = options.allowPrivate ?? false;
    this.#allowLocalRemote = options.allowLocalRemote ?? false;
    this.#gitRunner = options.gitRunner;
    this.#timeoutMs = options.timeoutMs;
  }

  get allowPrivate(): boolean {
    return this.#allowPrivate;
  }

  get allowLocalRemote(): boolean {
    return this.#allowLocalRemote;
  }

  async #loadRow(): Promise<GitSyncConfigRow | undefined> {
    return this.#storage.get<GitSyncConfigRow>("SELECT * FROM git_sync_config WHERE id = ?", [
      DEFAULT_GIT_SYNC_CONFIG_ID,
    ]);
  }

  async #maxEventSeq(): Promise<number> {
    const row = await this.#storage.get<{ max_seq: number | null }>(
      "SELECT MAX(seq) AS max_seq FROM events",
    );
    return Number(row?.max_seq ?? 0);
  }

  /** Returns the masked Git sync configuration and status (never includes `auth_token`). */
  async getConfig(): Promise<GitSyncConfigSummary> {
    return rowToSummary(await this.#loadRow());
  }

  /** Updates Git sync configuration (human actors only). */
  async configure(actor: string, input: GitSyncConfigInput): Promise<GitSyncConfigSummary> {
    assertHumanActor(actor);

    const existing = await this.#loadRow();
    const now = this.#clock.now();

    const nextEnabled =
      input.enabled !== undefined
        ? input.enabled
        : existing
          ? Number(existing.enabled) === 1
          : false;
    const nextRemoteUrl =
      input.remote_url !== undefined ? input.remote_url.trim() : (existing?.remote_url ?? "");
    const nextBranch = validateGitBranch(
      input.branch !== undefined
        ? input.branch.trim()
        : (existing?.branch ?? DEFAULT_GIT_SYNC_BRANCH),
    );
    const nextSubdir = validateGitSubdir(
      input.subdir !== undefined ? input.subdir.trim() : (existing?.subdir ?? ""),
    );
    const nextIncludeDrafts =
      input.include_drafts !== undefined
        ? input.include_drafts
        : existing
          ? Number(existing.include_drafts) === 1
          : false;
    const author = validateGitAuthor(
      input.commit_author_name !== undefined
        ? input.commit_author_name.trim()
        : (existing?.commit_author_name ?? DEFAULT_GIT_SYNC_AUTHOR_NAME),
      input.commit_author_email !== undefined
        ? input.commit_author_email.trim()
        : (existing?.commit_author_email ?? DEFAULT_GIT_SYNC_AUTHOR_EMAIL),
    );
    const nextCommitMessage = validateCommitMessage(
      input.commit_message !== undefined
        ? input.commit_message.trim()
        : (existing?.commit_message ?? DEFAULT_GIT_SYNC_COMMIT_MESSAGE),
    );
    const nextAllowLocal =
      input.allow_local_remote !== undefined
        ? input.allow_local_remote
        : existing
          ? Number(existing.allow_local_remote) === 1
          : false;

    let nextAuthToken: string | null = existing?.auth_token ?? null;
    if (input.clear_auth_token === true) {
      nextAuthToken = null;
    } else if (input.auth_token !== undefined) {
      nextAuthToken = input.auth_token === "" ? null : input.auth_token;
    }

    if (nextEnabled && nextRemoteUrl === "") {
      throw new LoredeskError(
        "INVALID_INPUT",
        "Git sync remote_url is required when Git sync is enabled",
      );
    }

    let validatedUrl = nextRemoteUrl;
    if (nextRemoteUrl !== "") {
      const checked = validateGitRemoteUrl(nextRemoteUrl, {
        allowLocalRemote: nextAllowLocal || this.#allowLocalRemote,
        allowPrivate: this.#allowPrivate,
      });
      validatedUrl = checked.url;
    }

    const wasEnabled = existing ? Number(existing.enabled) === 1 : false;
    let nextLastEventSeq = Number(existing?.last_event_seq ?? 0);
    if (nextEnabled && !wasEnabled && nextLastEventSeq === 0) {
      nextLastEventSeq = await this.#maxEventSeq();
    }

    await this.#storage.run(
      `INSERT INTO git_sync_config (
         id, enabled, remote_url, branch, subdir, include_drafts,
         commit_author_name, commit_author_email, commit_message,
         auth_token, allow_local_remote, last_event_seq,
         last_sync_at, last_sync_status, last_commit_sha, last_error,
         consecutive_failures, updated_at, updated_by
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         enabled = excluded.enabled,
         remote_url = excluded.remote_url,
         branch = excluded.branch,
         subdir = excluded.subdir,
         include_drafts = excluded.include_drafts,
         commit_author_name = excluded.commit_author_name,
         commit_author_email = excluded.commit_author_email,
         commit_message = excluded.commit_message,
         auth_token = excluded.auth_token,
         allow_local_remote = excluded.allow_local_remote,
         last_event_seq = excluded.last_event_seq,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      [
        DEFAULT_GIT_SYNC_CONFIG_ID,
        nextEnabled ? 1 : 0,
        validatedUrl,
        nextBranch,
        nextSubdir,
        nextIncludeDrafts ? 1 : 0,
        author.name,
        author.email,
        nextCommitMessage,
        nextAuthToken,
        nextAllowLocal ? 1 : 0,
        nextLastEventSeq,
        existing?.last_sync_at ?? null,
        existing?.last_sync_status ?? null,
        existing?.last_commit_sha ?? null,
        existing?.last_error ?? null,
        Number(existing?.consecutive_failures ?? 0),
        now,
        actor,
      ],
    );

    return this.getConfig();
  }

  /** Disables Git sync and clears any stored auth token (human actors only). */
  async disable(actor: string): Promise<GitSyncConfigSummary> {
    assertHumanActor(actor);
    const existing = await this.#loadRow();
    const now = this.#clock.now();

    if (!existing) {
      await this.#storage.run(
        `INSERT INTO git_sync_config (id, enabled, auth_token, updated_at, updated_by)
         VALUES (?, 0, NULL, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = 0,
           auth_token = NULL,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
        [DEFAULT_GIT_SYNC_CONFIG_ID, now, actor],
      );
    } else {
      await this.#storage.run(
        `UPDATE git_sync_config
         SET enabled = 0, auth_token = NULL, updated_at = ?, updated_by = ?
         WHERE id = ?`,
        [now, actor, DEFAULT_GIT_SYNC_CONFIG_ID],
      );
    }
    return this.getConfig();
  }

  /**
   * Optional startup configuration from `LOREDESK_GIT_SYNC_*` environment variables.
   * Only seeds/updates configuration when `LOREDESK_GIT_SYNC_URL` is non-empty.
   */
  async bootstrapFromEnv(
    env: Record<string, string | undefined> = process.env,
    actor = "human:local",
  ): Promise<void> {
    const allowPrivateEnv = parseOptionalBoolEnv(env.LOREDESK_GIT_SYNC_ALLOW_PRIVATE);
    if (allowPrivateEnv !== undefined) {
      this.#allowPrivate = allowPrivateEnv;
    }
    const allowLocalEnv = parseOptionalBoolEnv(env.LOREDESK_GIT_SYNC_ALLOW_LOCAL);
    if (allowLocalEnv !== undefined) {
      this.#allowLocalRemote = allowLocalEnv;
    }

    const remoteUrl = env.LOREDESK_GIT_SYNC_URL?.trim();
    if (remoteUrl === undefined || remoteUrl === "") {
      return;
    }

    const enabledEnv = parseOptionalBoolEnv(env.LOREDESK_GIT_SYNC_ENABLED);
    const includeDraftsEnv = parseOptionalBoolEnv(env.LOREDESK_GIT_SYNC_INCLUDE_DRAFTS);
    const input: GitSyncConfigInput = {
      remote_url: remoteUrl,
      enabled: enabledEnv ?? true,
    };
    if (env.LOREDESK_GIT_SYNC_BRANCH?.trim()) {
      input.branch = env.LOREDESK_GIT_SYNC_BRANCH.trim();
    }
    if (env.LOREDESK_GIT_SYNC_SUBDIR !== undefined) {
      input.subdir = env.LOREDESK_GIT_SYNC_SUBDIR.trim();
    }
    if (env.LOREDESK_GIT_SYNC_TOKEN !== undefined && env.LOREDESK_GIT_SYNC_TOKEN !== "") {
      input.auth_token = env.LOREDESK_GIT_SYNC_TOKEN;
    }
    if (includeDraftsEnv !== undefined) {
      input.include_drafts = includeDraftsEnv;
    }
    if (allowLocalEnv !== undefined) {
      input.allow_local_remote = allowLocalEnv;
    }
    if (env.LOREDESK_GIT_SYNC_AUTHOR_NAME?.trim()) {
      input.commit_author_name = env.LOREDESK_GIT_SYNC_AUTHOR_NAME.trim();
    }
    if (env.LOREDESK_GIT_SYNC_AUTHOR_EMAIL?.trim()) {
      input.commit_author_email = env.LOREDESK_GIT_SYNC_AUTHOR_EMAIL.trim();
    }
    if (env.LOREDESK_GIT_SYNC_COMMIT_MESSAGE?.trim()) {
      input.commit_message = env.LOREDESK_GIT_SYNC_COMMIT_MESSAGE.trim();
    }

    await this.configure(actor, input);
  }

  /**
   * Checks whether publish-affecting events have occurred after `last_event_seq`.
   * Advances `last_event_seq` past purely non-triggering events (e.g. draft writes when
   * `include_drafts = false`) so they are not repeatedly scanned.
   */
  async hasPendingPublishEvents(): Promise<GitSyncPendingCheck> {
    const row = await this.#loadRow();
    if (!row || Number(row.enabled) !== 1 || row.remote_url.trim() === "") {
      return { pending: false, maxSeq: Number(row?.last_event_seq ?? 0) };
    }

    const lastSeq = Number(row.last_event_seq ?? 0);
    const includeDrafts = Number(row.include_drafts) === 1;
    const events = await this.#storage.all<EventScanRow>(
      "SELECT seq, kind, payload FROM events WHERE seq > ? ORDER BY seq ASC",
      [lastSeq],
    );

    if (events.length === 0) {
      return { pending: false, maxSeq: lastSeq };
    }

    let maxSeq = lastSeq;
    let hasTrigger = false;
    for (const ev of events) {
      const seq = Number(ev.seq);
      if (seq > maxSeq) maxSeq = seq;
      if (!hasTrigger && PUBLISH_TRIGGER_EVENT_KINDS.has(ev.kind)) {
        const payload = safeParseJsonObject(ev.payload);
        if (isGitSyncPublishTriggerEvent(ev.kind, payload, includeDrafts)) {
          hasTrigger = true;
        }
      }
    }

    if (!hasTrigger && maxSeq > lastSeq) {
      await this.#storage.run(
        `UPDATE git_sync_config
         SET last_event_seq = ?
         WHERE id = ? AND last_event_seq < ?`,
        [maxSeq, DEFAULT_GIT_SYNC_CONFIG_ID, maxSeq],
      );
      return { pending: false, maxSeq };
    }

    return { pending: hasTrigger, maxSeq };
  }

  /**
   * Runs a Git sync now, serializing and coalescing concurrent calls so two git operations
   * never run simultaneously while still capturing writes that landed mid-sync.
   */
  async syncNow(options: GitSyncNowOptions = {}): Promise<GitSyncRunResult> {
    if (options.actor !== undefined) {
      assertHumanActor(options.actor);
    }
    const force = options.onlyIfPending !== true;

    if (this.#activeSync === null) {
      const promise = this.#executeSyncOnce(!force);
      this.#activeSync = promise;
      try {
        return await promise;
      } finally {
        if (this.#activeSync === promise) {
          this.#activeSync = null;
        }
      }
    }

    // Coalesce concurrent callers into a single follow-up sync run after the active one finishes.
    if (force) {
      this.#queuedForce = true;
    }
    if (this.#queuedSync === null) {
      const waitFor = this.#activeSync;
      const queued = waitFor
        .catch(() => undefined)
        .then(async () => {
          const runForce = this.#queuedForce;
          this.#queuedForce = false;
          this.#queuedSync = null;
          const next = this.#executeSyncOnce(!runForce);
          this.#activeSync = next;
          try {
            return await next;
          } finally {
            if (this.#activeSync === next) {
              this.#activeSync = null;
            }
          }
        });
      this.#queuedSync = queued;
    }
    return this.#queuedSync;
  }

  async #executeSyncOnce(onlyIfPending: boolean): Promise<GitSyncRunResult> {
    const row = await this.#loadRow();
    if (!row || row.remote_url.trim() === "") {
      if (onlyIfPending) {
        return {
          status: "noop",
          commit_sha: row?.last_commit_sha ?? null,
          files_exported: 0,
          files_removed: 0,
          synced_at: this.#clock.now(),
          event_seq: Number(row?.last_event_seq ?? 0),
        };
      }
      throw new LoredeskError("INVALID_INPUT", "Git sync remote_url is not configured");
    }

    if (onlyIfPending) {
      if (Number(row.enabled) !== 1) {
        return {
          status: "noop",
          commit_sha: row.last_commit_sha,
          files_exported: 0,
          files_removed: 0,
          synced_at: this.#clock.now(),
          event_seq: Number(row.last_event_seq ?? 0),
        };
      }
      const pending = await this.hasPendingPublishEvents();
      if (!pending.pending) {
        return {
          status: "noop",
          commit_sha: row.last_commit_sha,
          files_exported: 0,
          files_removed: 0,
          synced_at: this.#clock.now(),
          event_seq: pending.maxSeq,
        };
      }
    }

    // Capture the latest event seq BEFORE rendering the bundle so concurrent writes
    // arriving during the git push keep seq > targetSeq and trigger a follow-up sync.
    const targetSeq = await this.#maxEventSeq();
    const mirrorConfig: GitSyncMirrorConfig = {
      remote_url: row.remote_url,
      branch: row.branch,
      subdir: row.subdir,
      include_drafts: Number(row.include_drafts) === 1,
      commit_author_name: row.commit_author_name,
      commit_author_email: row.commit_author_email,
      commit_message: row.commit_message,
      auth_token: row.auth_token,
      allow_local_remote: Number(row.allow_local_remote) === 1,
    };

    try {
      const result = await syncOkfToGit(this.#storage, mirrorConfig, {
        clock: this.#clock,
        eventSeq: targetSeq,
        allowPrivate: this.#allowPrivate,
        allowLocalRemote: mirrorConfig.allow_local_remote || this.#allowLocalRemote,
        ...(this.#gitRunner !== undefined ? { gitRunner: this.#gitRunner } : {}),
        ...(this.#timeoutMs !== undefined ? { timeoutMs: this.#timeoutMs } : {}),
      });

      await this.#storage.run(
        `UPDATE git_sync_config
         SET last_event_seq = CASE WHEN last_event_seq < ? THEN ? ELSE last_event_seq END,
             last_sync_at = ?,
             last_sync_status = ?,
             last_commit_sha = ?,
             last_error = NULL,
             consecutive_failures = 0,
             updated_at = ?
         WHERE id = ?`,
        [
          targetSeq,
          targetSeq,
          result.synced_at,
          result.status,
          result.commit_sha,
          result.synced_at,
          DEFAULT_GIT_SYNC_CONFIG_ID,
        ],
      );

      return result;
    } catch (error) {
      const now = this.#clock.now();
      const rawMessage = error instanceof Error ? error.message : "Git sync failed";
      const redactedMessage = redactGitCredentials(rawMessage, [row.auth_token]);

      await this.#storage.run(
        `UPDATE git_sync_config
         SET last_sync_at = ?,
             last_sync_status = 'error',
             last_error = ?,
             consecutive_failures = consecutive_failures + 1,
             updated_at = ?
         WHERE id = ?`,
        [now, redactedMessage, now, DEFAULT_GIT_SYNC_CONFIG_ID],
      );

      if (isLoredeskError(error) && error.code === "INVALID_INPUT") {
        throw new LoredeskError("INVALID_INPUT", redactedMessage);
      }
      throw new LoredeskError("GIT_SYNC_FAILED", redactedMessage);
    }
  }
}
