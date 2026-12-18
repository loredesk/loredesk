import { createHash, randomBytes } from "node:crypto";
import { ANONYMOUS_ACL_ACTOR } from "./acl/matcher.js";
import type { Clock } from "./clock.js";
import { LoredeskError } from "./errors.js";
import { type ActorKind, parseActorId } from "./ids.js";
import type { Storage } from "./storage/types.js";

/** Host-granted roles assignable to an actor. */
export const ACTOR_ROLES = ["sleeper"] as const;
export type ActorRole = (typeof ACTOR_ROLES)[number];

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
