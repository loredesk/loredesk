import { createHash, randomBytes } from "node:crypto";
import { ANONYMOUS_ACL_ACTOR } from "./acl/matcher.js";
import type { Clock } from "./clock.js";
import { LoredeskError } from "./errors.js";
import { type ActorKind, parseActorId } from "./ids.js";
import type { Storage } from "./storage/types.js";

/** Host-granted roles assignable to an actor. */
export const ACTOR_ROLES = ["sleeper"] as const;
export type ActorRole = (typeof ACTOR_ROLES)[number];

/** Default actor id created/updated by `bootstrapAdminFromEnv` when `LOREDESK_BOOTSTRAP_ACTOR` is unset. */
export const DEFAULT_BOOTSTRAP_ACTOR = "human:admin";

/** Minimum length for `LOREDESK_ADMIN_TOKEN` env bootstrap secret. */
export const MIN_ADMIN_TOKEN_LENGTH = 16;

export interface BootstrapAdminOptions {
  env?: Record<string, string | undefined>;
}

export type BootstrapAdminResult =
  | { bootstrapped: false }
  | {
      bootstrapped: true;
      actor: ActorRecord;
      created: boolean;
      tokenUpdated: boolean;
    };

export interface EnsureActorWithTokenHashResult {
  actor: ActorRecord;
  created: boolean;
  tokenUpdated: boolean;
}

export interface CreateActorOptions {
  name?: string;
  withToken?: boolean;
  role?: ActorRole;
}

export interface CreateActorResult extends AddActorResult {
  role?: ActorRole;
}

export interface RevokeTokensResult {
  id: string;
  revoked: boolean;
  oauth_tokens_revoked: number;
}

export interface RemoveActorResult {
  id: string;
  deleted: boolean;
  deactivated: boolean;
  tokens_revoked: boolean;
}

export interface ActorRoleRecord {
  actor: string;
  role: ActorRole;
  granted_at: string;
}

export function isActorRole(value: string): value is ActorRole {
  return (ACTOR_ROLES as readonly string[]).includes(value);
}

function assertActorRole(role: string): ActorRole {
  if (!isActorRole(role)) {
    throw new LoredeskError("INVALID_ARGUMENT", `Unknown actor role: '${role}'`, { role });
  }
  return role;
}

async function assertNoRestrictiveAclForSleeper(db: Storage, actorId: string): Promise<void> {
  const restrictive = await db.get<{ prefix: string; access: string }>(
    "SELECT prefix, access FROM acl WHERE actor = ? AND access IN ('none', 'read') ORDER BY prefix ASC LIMIT 1",
    [actorId],
  );
  if (restrictive) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Cannot grant the 'sleeper' role to '${actorId}' while it has restrictive ('none'/'read') ACL rules; remove them with 'loredesk acl unset ${actorId} <prefix>' first`,
      {
        actor: actorId,
        role: "sleeper",
        prefix: restrictive.prefix,
        access: restrictive.access,
      },
    );
  }
}

export interface ActorRecord {
  id: string;
  kind: ActorKind;
  name: string;
  has_token: boolean;
  created_at: string;
}

export interface AddActorOptions {
  name?: string;
  /** Generate and store a new bearer token hash; the plaintext token is returned once. */
  withToken?: boolean;
}

export interface AddActorResult extends ActorRecord {
  /** Plaintext bearer token (only returned when withToken is true). */
  token?: string;
}

export interface IssueTokenOptions {
  /** Replace an existing token if the actor already has one (default false). */
  rotate?: boolean;
  /** Display name used when creating a missing actor. */
  name?: string;
}

export interface IssueTokenResult extends ActorRecord {
  /** Plaintext bearer token when newly issued or rotated; undefined if an existing token was preserved. */
  token?: string;
  /** True when a new token was generated and stored during this call. */
  tokenIssued: boolean;
  /** True when an existing token was replaced (implies tokenIssued is true). */
  rotated: boolean;
  /** True when the actor row already existed inside the issuing transaction before this call. */
  existedBefore: boolean;
  /** Stored token hash before this call, or null if the actor did not exist or had no token. */
  previousTokenHash: string | null;
}

/** Hashes a bearer token using SHA-256 hex (never store plaintext tokens). */
export function hashActorToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Generates a random opaque bearer token prefixed with `ld_`. */
export function generateActorToken(): string {
  return `ld_${randomBytes(24).toString("base64url")}`;
}

/**
 * Manages actor registration and bearer token lookup.
 */
export class ActorService {
  readonly #storage: Storage;
  readonly #clock: Clock;

  constructor(options: { storage: Storage; clock: Clock }) {
    this.#storage = options.storage;
    this.#clock = options.clock;
  }

  /**
   * Registers an actor (or updates its name / rotates its token if it already exists).
   */
  async addActor(id: string, options: AddActorOptions = {}): Promise<AddActorResult> {
    const ref = parseActorId(id);
    if (ref.id === ANONYMOUS_ACL_ACTOR && options.withToken) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `'${ANONYMOUS_ACL_ACTOR}' is reserved for anonymous public-read visitors and cannot have a token`,
        { actor: ref.id },
      );
    }
    const name = options.name ?? ref.slug;
    const now = this.#clock.now();
    const token = options.withToken ? generateActorToken() : undefined;
    const tokenHash = token !== undefined ? hashActorToken(token) : null;

    return this.#storage.transaction(async (tx) => {
      const existing = await tx.get<{
        id: string;
        kind: ActorKind;
        name: string;
        token_hash: string | null;
        created_at: string;
      }>("SELECT id, kind, name, token_hash, created_at FROM actors WHERE id = ?", [ref.id]);

      if (!existing) {
        await tx.run(
          "INSERT INTO actors (id, kind, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
          [ref.id, ref.kind, name, tokenHash, now],
        );
        const result: AddActorResult = {
          id: ref.id,
          kind: ref.kind,
          name,
          has_token: tokenHash !== null,
          created_at: now,
        };
        if (token !== undefined) result.token = token;
        return result;
      }

      const nextName = options.name ?? existing.name;
      const nextTokenHash = tokenHash ?? existing.token_hash;
      await tx.run("UPDATE actors SET name = ?, token_hash = ? WHERE id = ?", [
        nextName,
        nextTokenHash,
        ref.id,
      ]);
      const result: AddActorResult = {
        id: existing.id,
        kind: existing.kind,
        name: nextName,
        has_token: nextTokenHash !== null,
        created_at: existing.created_at,
      };
      if (token !== undefined) result.token = token;
      return result;
    });
  }

  /** Returns a registered actor by id, or undefined if not registered. */
  async getActor(id: string): Promise<ActorRecord | undefined> {
    const ref = parseActorId(id);
    const row = await this.#storage.get<{
      id: string;
      kind: ActorKind;
      name: string;
      token_hash: string | null;
      created_at: string;
    }>("SELECT id, kind, name, token_hash, created_at FROM actors WHERE id = ?", [ref.id]);
    if (!row) return undefined;
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      has_token: row.token_hash !== null,
      created_at: row.created_at,
    };
  }

  /** Returns true when the actor exists and has an active bearer token hash stored. */
  async hasToken(id: string): Promise<boolean> {
    const actor = await this.getActor(id);
    return actor?.has_token ?? false;
  }

  /**
   * Ensures an actor exists without modifying any existing token.
   * Creates the actor if missing; preserves existing name unless `options.name` is given.
   */
  async ensureActor(id: string, options: { name?: string } = {}): Promise<ActorRecord> {
    const result = await this.addActor(id, {
      withToken: false,
      ...(options.name !== undefined ? { name: options.name } : {}),
    });
    return {
      id: result.id,
      kind: result.kind,
      name: result.name,
      has_token: result.has_token,
      created_at: result.created_at,
    };
  }

  /**
   * Ensures an actor exists and issues a bearer token if none exists.
   * When the actor already has a token, preserves it and returns `tokenIssued: false`
   * unless `options.rotate` is true, in which case the old token is invalidated.
   */
  async issueToken(id: string, options: IssueTokenOptions = {}): Promise<IssueTokenResult> {
    const ref = parseActorId(id);
    if (ref.id === ANONYMOUS_ACL_ACTOR) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `'${ANONYMOUS_ACL_ACTOR}' is reserved for anonymous public-read visitors and cannot have a token`,
        { actor: ref.id },
      );
    }
    const now = this.#clock.now();

    return this.#storage.transaction(async (tx) => {
      const existing = await tx.get<{
        id: string;
        kind: ActorKind;
        name: string;
        token_hash: string | null;
        created_at: string;
      }>("SELECT id, kind, name, token_hash, created_at FROM actors WHERE id = ?", [ref.id]);

      if (!existing) {
        const name = options.name ?? ref.slug;
        const token = generateActorToken();
        const tokenHash = hashActorToken(token);
        await tx.run(
          "INSERT INTO actors (id, kind, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
          [ref.id, ref.kind, name, tokenHash, now],
        );
        return {
          id: ref.id,
          kind: ref.kind,
          name,
          has_token: true,
          created_at: now,
          token,
          tokenIssued: true,
          rotated: false,
          existedBefore: false,
          previousTokenHash: null,
        };
      }

      if (existing.token_hash !== null && !options.rotate) {
        return {
          id: existing.id,
          kind: existing.kind,
          name: existing.name,
          has_token: true,
          created_at: existing.created_at,
          tokenIssued: false,
          rotated: false,
          existedBefore: true,
          previousTokenHash: existing.token_hash,
        };
      }

      const token = generateActorToken();
      const tokenHash = hashActorToken(token);
      const nextName = options.name ?? existing.name;
      await tx.run("UPDATE actors SET name = ?, token_hash = ? WHERE id = ?", [
        nextName,
        tokenHash,
        ref.id,
      ]);
      return {
        id: existing.id,
        kind: existing.kind,
        name: nextName,
        has_token: true,
        created_at: existing.created_at,
        token,
        tokenIssued: true,
        rotated: existing.token_hash !== null,
        existedBefore: true,
        previousTokenHash: existing.token_hash,
      };
    });
  }

  /** Convenience helper that ensures the actor exists and rotates (or issues) its bearer token. */
  async rotateToken(id: string, options: { name?: string } = {}): Promise<IssueTokenResult> {
    return this.issueToken(id, { ...options, rotate: true });
  }

  /**
   * Idempotently ensures an actor exists with the given precomputed SHA-256 token hash.
   * Preserves existing `name` and `created_at` when updating an existing actor's token hash,
   * and skips the `UPDATE` when the hash already matches.
   */
  async ensureActorWithTokenHash(
    id: string,
    tokenHash: string,
    options: { name?: string } = {},
  ): Promise<EnsureActorWithTokenHashResult> {
    const ref = parseActorId(id);
    return this.#storage.transaction(async (tx) => {
      if (ref.id === ANONYMOUS_ACL_ACTOR) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `'${ANONYMOUS_ACL_ACTOR}' is reserved for anonymous public-read visitors and cannot have a token`,
          { actor: ref.id },
        );
      }

      const existing = await tx.get<{
        id: string;
        kind: ActorKind;
        name: string;
        token_hash: string | null;
        created_at: string;
      }>("SELECT id, kind, name, token_hash, created_at FROM actors WHERE id = ?", [ref.id]);

      if (!existing) {
        const name = options.name ?? ref.slug;
        const now = this.#clock.now();
        await tx.run(
          "INSERT INTO actors (id, kind, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
          [ref.id, ref.kind, name, tokenHash, now],
        );
        return {
          actor: {
            id: ref.id,
            kind: ref.kind,
            name,
            has_token: true,
            created_at: now,
          },
          created: true,
          tokenUpdated: true,
        };
      }

      if (existing.token_hash === tokenHash) {
        return {
          actor: {
            id: existing.id,
            kind: existing.kind,
            name: existing.name,
            has_token: true,
            created_at: existing.created_at,
          },
          created: false,
          tokenUpdated: false,
        };
      }

      await tx.run("UPDATE actors SET token_hash = ? WHERE id = ?", [tokenHash, ref.id]);
      return {
        actor: {
          id: existing.id,
          kind: existing.kind,
          name: existing.name,
          has_token: true,
          created_at: existing.created_at,
        },
        created: false,
        tokenUpdated: true,
      };
    });
  }

  /**
   * Creates a new actor, failing with `CONFLICT` if the actor already exists.
   * Optionally issues a one-time bearer token (stored only as SHA-256) and/or grants a role.
   */
  async createActor(id: string, options: CreateActorOptions = {}): Promise<CreateActorResult> {
    return this.#storage.transaction(async (tx) => {
      const ref = parseActorId(id);
      if (ref.id === ANONYMOUS_ACL_ACTOR && (options.withToken || options.role !== undefined)) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `'${ANONYMOUS_ACL_ACTOR}' is reserved for anonymous public-read visitors and cannot have a token or role`,
          { actor: ref.id },
        );
      }
      const validRole = options.role !== undefined ? assertActorRole(options.role) : undefined;

      const existing = await tx.get<{ id: string }>("SELECT id FROM actors WHERE id = ?", [ref.id]);
      if (existing) {
        throw new LoredeskError("CONFLICT", `Actor '${ref.id}' already exists`, { actor: ref.id });
      }

      const name = options.name ?? ref.slug;
      const now = this.#clock.now();
      const token = options.withToken ? generateActorToken() : undefined;
      const tokenHash = token !== undefined ? hashActorToken(token) : null;

      await tx.run(
        "INSERT INTO actors (id, kind, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
        [ref.id, ref.kind, name, tokenHash, now],
      );
      if (validRole !== undefined) {
        await tx.run("INSERT INTO actor_roles (actor, role, granted_at) VALUES (?, ?, ?)", [
          ref.id,
          validRole,
          now,
        ]);
      }

      const result: CreateActorResult = {
        id: ref.id,
        kind: ref.kind,
        name,
        has_token: tokenHash !== null,
        created_at: now,
      };
      if (token !== undefined) result.token = token;
      if (validRole !== undefined) result.role = validRole;
      return result;
    });
  }

  /**
   * Issues or rotates a bearer token for an existing actor.
   * Fails with `NOT_FOUND` if the actor does not exist, or `CONFLICT` if the actor already
   * has an active token and `options.rotate === false`.
   */
  async issueTokenForExisting(
    id: string,
    options: { rotate?: boolean } = {},
  ): Promise<IssueTokenResult> {
    return this.#storage.transaction(async (tx) => {
      const ref = parseActorId(id);
      if (ref.id === ANONYMOUS_ACL_ACTOR) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `'${ANONYMOUS_ACL_ACTOR}' is reserved for anonymous public-read visitors and cannot have a token`,
          { actor: ref.id },
        );
      }

      const existing = await tx.get<{
        id: string;
        kind: ActorKind;
        name: string;
        token_hash: string | null;
        created_at: string;
      }>("SELECT id, kind, name, token_hash, created_at FROM actors WHERE id = ?", [ref.id]);

      if (!existing) {
        throw new LoredeskError("NOT_FOUND", `Actor '${ref.id}' not found`, { actor: ref.id });
      }
      if (existing.token_hash !== null && options.rotate === false) {
        throw new LoredeskError(
          "CONFLICT",
          `Actor '${ref.id}' already has an active token; pass rotate: true to replace it`,
          { actor: ref.id },
        );
      }

      const token = generateActorToken();
      const tokenHash = hashActorToken(token);
      await tx.run("UPDATE actors SET token_hash = ? WHERE id = ?", [tokenHash, ref.id]);
      return {
        id: existing.id,
        kind: existing.kind,
        name: existing.name,
        has_token: true,
        created_at: existing.created_at,
        token,
        tokenIssued: true,
        rotated: existing.token_hash !== null,
        existedBefore: true,
        previousTokenHash: existing.token_hash,
      };
    });
  }

  /**
   * Revokes an actor's static bearer token and deletes all OAuth tokens and authorization codes
   * issued for that actor. Throws `NOT_FOUND` if the actor does not exist.
   */
  async revokeTokens(id: string): Promise<RevokeTokensResult> {
    return this.#storage.transaction(async (tx) => {
      const ref = parseActorId(id);
      const existing = await tx.get<{ id: string; token_hash: string | null }>(
        "SELECT id, token_hash FROM actors WHERE id = ?",
        [ref.id],
      );
      if (!existing) {
        throw new LoredeskError("NOT_FOUND", `Actor '${ref.id}' not found`, { actor: ref.id });
      }

      const hadToken = existing.token_hash !== null;
      await tx.run("UPDATE actors SET token_hash = NULL WHERE id = ?", [ref.id]);
      const oauthRes = await tx.run("DELETE FROM oauth_tokens WHERE actor_id = ?", [ref.id]);
      await tx.run("DELETE FROM oauth_codes WHERE actor_id = ?", [ref.id]);
      return {
        id: ref.id,
        revoked: hadToken || oauthRes.changes > 0,
        oauth_tokens_revoked: oauthRes.changes,
      };
    });
  }

  /**
   * Removes or deactivates an actor.
   * - Protects the last active `human:*` admin with `LAST_ADMIN` (409).
   * - Always revokes bearer/OAuth tokens, roles, and ACL rules.
   * - Hard-deletes the `actors` row when unreferenced by content/audit tables; otherwise keeps
   *   the row deactivated (`token_hash = NULL`) to preserve referential integrity and history.
   */
  async removeActor(id: string): Promise<RemoveActorResult> {
    return this.#storage.transaction(async (tx) => {
      const ref = parseActorId(id);
      if (ref.id === ANONYMOUS_ACL_ACTOR) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `'${ANONYMOUS_ACL_ACTOR}' is reserved for anonymous public-read visitors and cannot be removed`,
          { actor: ref.id },
        );
      }

      const existing = await tx.get<{
        id: string;
        kind: ActorKind;
        token_hash: string | null;
      }>("SELECT id, kind, token_hash FROM actors WHERE id = ?", [ref.id]);
      if (!existing) {
        throw new LoredeskError("NOT_FOUND", `Actor '${ref.id}' not found`, { actor: ref.id });
      }

      if (existing.kind === "human") {
        const totalRow = await tx.get<{ cnt: number | string }>(
          "SELECT COUNT(*) AS cnt FROM actors WHERE kind = 'human' AND id <> ?",
          [ref.id],
        );
        const tokenizedRow = await tx.get<{ cnt: number | string }>(
          "SELECT COUNT(*) AS cnt FROM actors WHERE kind = 'human' AND id <> ? AND token_hash IS NOT NULL",
          [ref.id],
        );
        const otherHumansTotal = Number(totalRow?.cnt ?? 0);
        const otherTokenizedHumans = Number(tokenizedRow?.cnt ?? 0);
        if (
          (existing.token_hash !== null && otherTokenizedHumans === 0) ||
          otherHumansTotal === 0
        ) {
          throw new LoredeskError(
            "LAST_ADMIN",
            "Cannot delete or deactivate the last active admin actor",
            { actor: ref.id },
          );
        }
      }

      await tx.run("UPDATE actors SET token_hash = NULL WHERE id = ?", [ref.id]);
      await tx.run("DELETE FROM oauth_tokens WHERE actor_id = ?", [ref.id]);
      await tx.run("DELETE FROM oauth_codes WHERE actor_id = ?", [ref.id]);
      await tx.run("DELETE FROM actor_roles WHERE actor = ?", [ref.id]);
      await tx.run("DELETE FROM acl WHERE actor = ?", [ref.id]);

      const refChecks: readonly [string, readonly string[]][] = [
        ["SELECT 1 AS found FROM concepts WHERE author = ? LIMIT 1", [ref.id]],
        ["SELECT 1 AS found FROM changes WHERE actor = ? LIMIT 1", [ref.id]],
        ["SELECT 1 AS found FROM concept_revisions WHERE content_author = ? LIMIT 1", [ref.id]],
        ["SELECT 1 AS found FROM projects WHERE owner = ? LIMIT 1", [ref.id]],
        [
          "SELECT 1 AS found FROM tasks WHERE assignee = ? OR created_by = ? OR lease_owner = ? LIMIT 1",
          [ref.id, ref.id, ref.id],
        ],
        ["SELECT 1 AS found FROM scratch WHERE actor = ? LIMIT 1", [ref.id]],
        ["SELECT 1 AS found FROM sleeps WHERE actor = ? LIMIT 1", [ref.id]],
        ["SELECT 1 AS found FROM webhooks WHERE created_by = ? LIMIT 1", [ref.id]],
      ];

      let referenced = false;
      for (const [sql, params] of refChecks) {
        const hit = await tx.get<{ found: number }>(sql, [...params]);
        if (hit !== undefined) {
          referenced = true;
          break;
        }
      }

      if (!referenced) {
        await tx.run("DELETE FROM actors WHERE id = ?", [ref.id]);
        return {
          id: ref.id,
          deleted: true,
          deactivated: false,
          tokens_revoked: true,
        };
      }

      return {
        id: ref.id,
        deleted: false,
        deactivated: true,
        tokens_revoked: true,
      };
    });
  }

  /** Resolves a plaintext bearer token to its actor id, or undefined if unknown. */
  async resolveToken(token: string): Promise<string | undefined> {
    if (token.trim() === "") return undefined;
    const hash = hashActorToken(token);
    const row = await this.#storage.get<{ id: string }>(
      "SELECT id FROM actors WHERE token_hash = ?",
      [hash],
    );
    if (!row || row.id === ANONYMOUS_ACL_ACTOR) return undefined;
    return row.id;
  }

  /** Lists all registered actors, ordered by id (excluding the reserved anonymous ACL principal). */
  async listActors(): Promise<ActorRecord[]> {
    const rows = await this.#storage.all<{
      id: string;
      kind: ActorKind;
      name: string;
      token_hash: string | null;
      created_at: string;
    }>("SELECT id, kind, name, token_hash, created_at FROM actors WHERE id <> ? ORDER BY id", [
      ANONYMOUS_ACL_ACTOR,
    ]);
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      has_token: row.token_hash !== null,
      created_at: row.created_at,
    }));
  }

  /**
   * Validates that `role` can be granted to `id` (rejecting the reserved anonymous
   * principal and rejecting `'sleeper'` when the actor has any `'none'`/`'read'` ACL rule).
   */
  async assertCanGrantRole(id: string, role: ActorRole): Promise<void> {
    const ref = parseActorId(id);
    if (ref.id === ANONYMOUS_ACL_ACTOR) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `'${ANONYMOUS_ACL_ACTOR}' is reserved for anonymous public-read visitors and cannot hold roles`,
        { actor: ref.id, role },
      );
    }
    const validRole = assertActorRole(role);
    if (validRole === "sleeper") {
      await assertNoRestrictiveAclForSleeper(this.#storage, ref.id);
    }
  }

  /**
   * Grants a host-level role (e.g. `'sleeper'`) to an actor.
   * Ensures the actor row exists without modifying any existing name or token.
   * Idempotent: granting an already-held role preserves its original `granted_at`.
   */
  async grantRole(id: string, role: ActorRole): Promise<ActorRoleRecord> {
    const ref = parseActorId(id);
    if (ref.id === ANONYMOUS_ACL_ACTOR) {
      throw new LoredeskError(
        "INVALID_INPUT",
        `'${ANONYMOUS_ACL_ACTOR}' is reserved for anonymous public-read visitors and cannot hold roles`,
        { actor: ref.id, role },
      );
    }
    const validRole = assertActorRole(role);
    const now = this.#clock.now();

    return this.#storage.transaction(async (tx) => {
      if (validRole === "sleeper") {
        await assertNoRestrictiveAclForSleeper(tx, ref.id);
      }
      await tx.run(
        "INSERT INTO actors (id, kind, name, token_hash, created_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT DO NOTHING",
        [ref.id, ref.kind, ref.slug, now],
      );
      await tx.run(
        "INSERT INTO actor_roles (actor, role, granted_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
        [ref.id, validRole, now],
      );
      const row = await tx.get<ActorRoleRecord>(
        "SELECT actor, role, granted_at FROM actor_roles WHERE actor = ? AND role = ?",
        [ref.id, validRole],
      );
      return row ?? { actor: ref.id, role: validRole, granted_at: now };
    });
  }

  /** Revokes a role from an actor. Returns true when a role row was removed. */
  async revokeRole(id: string, role: ActorRole): Promise<boolean> {
    const ref = parseActorId(id);
    const validRole = assertActorRole(role);
    const result = await this.#storage.run("DELETE FROM actor_roles WHERE actor = ? AND role = ?", [
      ref.id,
      validRole,
    ]);
    return result.changes > 0;
  }

  /** Returns true when the actor currently holds the given role (read-only). */
  async hasRole(id: string, role: ActorRole): Promise<boolean> {
    const ref = parseActorId(id);
    const validRole = assertActorRole(role);
    const row = await this.#storage.get<{ role: ActorRole }>(
      "SELECT role FROM actor_roles WHERE actor = ? AND role = ?",
      [ref.id, validRole],
    );
    return row !== undefined;
  }

  /** Lists all roles currently granted to an actor, ordered alphabetically (read-only). */
  async listRoles(id: string): Promise<ActorRole[]> {
    const ref = parseActorId(id);
    const rows = await this.#storage.all<{ role: ActorRole }>(
      "SELECT role FROM actor_roles WHERE actor = ? ORDER BY role",
      [ref.id],
    );
    return rows.map((row) => row.role);
  }

  /** Lists all granted roles across all actors, ordered by actor then role (read-only). */
  async listAllRoles(): Promise<ActorRoleRecord[]> {
    return this.#storage.all<ActorRoleRecord>(
      "SELECT actor, role, granted_at FROM actor_roles ORDER BY actor ASC, role ASC",
    );
  }
}

/**
 * Idempotently bootstraps a `human:*` admin actor from `LOREDESK_ADMIN_TOKEN` (and optional
 * `LOREDESK_BOOTSTRAP_ACTOR`, defaulting to `human:admin`).
 * Never returns or logs the raw token or its hash.
 */
export async function bootstrapAdminFromEnv(
  desk: { actors: ActorService },
  env: Record<string, string | undefined> = process.env,
): Promise<BootstrapAdminResult> {
  const rawToken = env.LOREDESK_ADMIN_TOKEN?.trim();
  if (rawToken === undefined || rawToken === "") {
    return { bootstrapped: false };
  }
  if (rawToken.length < MIN_ADMIN_TOKEN_LENGTH) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `LOREDESK_ADMIN_TOKEN must be at least ${MIN_ADMIN_TOKEN_LENGTH} characters long`,
    );
  }
  const rawActor = env.LOREDESK_BOOTSTRAP_ACTOR?.trim();
  const actorId = rawActor !== undefined && rawActor !== "" ? rawActor : DEFAULT_BOOTSTRAP_ACTOR;
  const ref = parseActorId(actorId);
  if (ref.kind !== "human") {
    throw new LoredeskError(
      "INVALID_INPUT",
      "LOREDESK_BOOTSTRAP_ACTOR must be a human:* actor (e.g. human:admin)",
      { actor: ref.id },
    );
  }
  const tokenHash = hashActorToken(rawToken);
  const { actor, created, tokenUpdated } = await desk.actors.ensureActorWithTokenHash(
    ref.id,
    tokenHash,
    { name: ref.slug },
  );
  return {
    bootstrapped: true,
    actor,
    created,
    tokenUpdated,
  };
}
