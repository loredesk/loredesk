import { type Clock, systemClock } from "../clock.js";
import { LoredeskError } from "../errors.js";
import { parseActorId } from "../ids.js";
import { onConflictTarget } from "../storage/dialect.js";
import type { Storage } from "../storage/types.js";
import {
  type AclAccess,
  type AclRule,
  type AclView,
  ANONYMOUS_ACL_ACTOR,
  createAclView,
  normalizeAclPrefix,
  validateAclAccess,
} from "./matcher.js";

/** `desk_settings` key storing the opt-in ACL read-only body redaction toggle (`"on"` | `"off"`). */
export const ACL_BODY_REDACTION_SETTING_KEY = "acl_body_redaction";

/**
 * Loads the desk-level opt-in ACL body redaction toggle from `desk_settings`.
 * Defaults to `false` (off) when absent or set to anything other than `"on"`.
 */
export async function loadAclBodyRedaction(db: Storage): Promise<boolean> {
  const row = await db.get<{ value: string }>("SELECT value FROM desk_settings WHERE key = ?", [
    ACL_BODY_REDACTION_SETTING_KEY,
  ]);
  return row?.value === "on";
}

export interface AclUnsetResult {
  actor: string;
  prefix: string;
  removed: true;
}

/**
 * Manages path-prefix ACL rules per actor (`acl` table).
 * Rules are managed on the desk host via CLI and read-only inspected per D7.
 */
export class AclService {
  readonly #storage: Storage;
  readonly #clock: Clock;

  constructor(options: { storage: Storage; clock?: Clock }) {
    this.#storage = options.storage;
    this.#clock = options.clock ?? systemClock;
  }

  /**
   * Creates or updates an ACL rule for `(actor, prefix)`.
   * Automatically registers the reserved anonymous principal (`agent:anonymous`,
   * with `token_hash = NULL`) inside the same transaction if it does not yet exist.
   * Throws `NOT_FOUND` for any other unregistered actor.
   */
  async set(actor: string, prefix: string, access: AclAccess): Promise<AclRule> {
    const ref = parseActorId(actor);
    const normalizedPrefix = normalizeAclPrefix(prefix);
    const validAccess = validateAclAccess(access);
    if (ref.id === ANONYMOUS_ACL_ACTOR && validAccess === "write") {
      throw new LoredeskError(
        "INVALID_INPUT",
        `'${ANONYMOUS_ACL_ACTOR}' represents anonymous public-read visitors, which are read-only; use 'none' or 'read'`,
        { actor: ref.id, access: validAccess },
      );
    }

    return this.#storage.transaction(async (tx) => {
      const existing = await tx.get<{ id: string }>("SELECT id FROM actors WHERE id = ?", [ref.id]);
      if (!existing) {
        if (ref.id === ANONYMOUS_ACL_ACTOR) {
          await tx.run(
            "INSERT INTO actors (id, kind, name, token_hash, created_at) VALUES (?, ?, ?, NULL, ?)",
            [ref.id, ref.kind, ref.slug, this.#clock.now()],
          );
        } else {
          throw new LoredeskError(
            "NOT_FOUND",
            `Actor '${ref.id}' not found. Register it first with 'loredesk actor add ${ref.id}'.`,
            { actor: ref.id },
          );
        }
      }
      if (validAccess !== "write") {
        const sleeperRole = await tx.get<{ role: string }>(
          "SELECT role FROM actor_roles WHERE actor = ? AND role = 'sleeper'",
          [ref.id],
        );
        if (sleeperRole) {
          throw new LoredeskError(
            "INVALID_INPUT",
            `Cannot set restrictive ACL ('${validAccess}') on '${ref.id}' while it holds the 'sleeper' role; revoke the role with 'loredesk actor role revoke ${ref.id} sleeper' first (only 'write' rules are allowed on a sleeper)`,
            { actor: ref.id, prefix: normalizedPrefix, access: validAccess, role: "sleeper" },
          );
        }
      }
      await tx.run(
        `INSERT INTO acl (actor, prefix, access)
         VALUES (?, ?, ?)
         ON CONFLICT ${onConflictTarget(tx.dialect, "actor", "prefix")} DO UPDATE SET access = excluded.access`,
        [ref.id, normalizedPrefix, validAccess],
      );
      return {
        actor: ref.id,
        prefix: normalizedPrefix,
        access: validAccess,
      };
    });
  }

  /**
   * Removes an ACL rule for `(actor, prefix)`.
   * Throws `NOT_FOUND` if no such rule exists.
   */
  async unset(actor: string, prefix: string): Promise<AclUnsetResult> {
    const ref = parseActorId(actor);
    const normalizedPrefix = normalizeAclPrefix(prefix);

    const result = await this.#storage.run("DELETE FROM acl WHERE actor = ? AND prefix = ?", [
      ref.id,
      normalizedPrefix,
    ]);
    if (result.changes === 0) {
      throw new LoredeskError(
        "NOT_FOUND",
        `ACL rule not found for actor '${ref.id}' and prefix '${normalizedPrefix}'`,
        { actor: ref.id, prefix: normalizedPrefix },
      );
    }
    return {
      actor: ref.id,
      prefix: normalizedPrefix,
      removed: true,
    };
  }

  /**
   * Lists ACL rules, optionally filtered to a single actor.
   * Ordered deterministically by `(actor, prefix)` ascending.
   */
  async list(actor?: string): Promise<AclRule[]> {
    if (actor !== undefined) {
      const ref = parseActorId(actor);
      const rows = await this.#storage.all<AclRule>(
        "SELECT actor, prefix, access FROM acl WHERE actor = ? ORDER BY prefix ASC",
        [ref.id],
      );
      return rows.map((row) => ({ actor: row.actor, prefix: row.prefix, access: row.access }));
    }
    const rows = await this.#storage.all<AclRule>(
      "SELECT actor, prefix, access FROM acl ORDER BY actor ASC, prefix ASC",
    );
    return rows.map((row) => ({ actor: row.actor, prefix: row.prefix, access: row.access }));
  }

  /**
   * Loads an actor's ACL view, or returns `null` when the actor has no rules (fast path).
   */
  async viewFor(actor: string): Promise<AclView | null> {
    const ref = parseActorId(actor);
    const rules = await this.list(ref.id);
    if (rules.length === 0) return null;
    return createAclView(ref.id, rules);
  }

  /**
   * Lists ACL rules visible to `caller` per D7:
   * - `human:*` actors see all rules across the desk.
   * - `agent:*` actors see only their own rules.
   */
  async listVisibleTo(caller: string): Promise<AclRule[]> {
    const ref = parseActorId(caller);
    if (ref.kind === "human") {
      return this.list();
    }
    return this.list(ref.id);
  }

  /**
   * Returns true if any restrictive ACL rule (`none` or `read`) exists in the desk.
   * Used at server startup to warn when `--public-read` is combined with ACL restrictions (D6).
   */
  async hasRestrictiveRules(): Promise<boolean> {
    const row = await this.#storage.get<{ found: number }>(
      "SELECT 1 AS found FROM acl WHERE access IN ('none', 'read') LIMIT 1",
    );
    return row !== undefined;
  }

  /**
   * Reads the opt-in desk-level ACL read-only body redaction toggle (`desk_settings`).
   * Off (`false`) by default.
   */
  async getBodyRedaction(): Promise<boolean> {
    return loadAclBodyRedaction(this.#storage);
  }

  /**
   * Sets the opt-in desk-level ACL read-only body redaction toggle (`desk_settings`).
   * Managed on the desk host via CLI only.
   */
  async setBodyRedaction(enabled: boolean): Promise<boolean> {
    const value = enabled ? "on" : "off";
    await this.#storage.run(
      `INSERT INTO desk_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT ${onConflictTarget(this.#storage.dialect, "key")} DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [ACL_BODY_REDACTION_SETTING_KEY, value, this.#clock.now()],
    );
    return enabled;
  }
}
