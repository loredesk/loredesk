import { randomBytes } from "node:crypto";
import { type Clock, LoredeskError, type Storage, systemClock } from "@loredesk/core";
import {
  type CloudDeskStatus,
  type CloudEntitlements,
  type CloudPlanId,
  type CloudSubscriptionStatus,
  isCloudDeskStatus,
  isCloudPlanId,
  isCloudSubscriptionStatus,
  resolveCloudEntitlements,
} from "./plans.js";
import { parseDeskSlug } from "./routing.js";
import type { WorkerControlPlaneStorageConfig, WorkerEnv } from "./types.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PG_UNIQUE_VIOLATION = "23505";

/** Public/control-plane account DTO. Never contains internal `tenant_id`. */
export interface CloudAccountDto {
  readonly id: string;
  readonly email: string;
  readonly externalUserId: string | null;
  readonly displayName: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Public/control-plane subscription DTO. Never contains internal `tenant_id`. */
export interface CloudSubscriptionDto {
  readonly id: string;
  readonly accountId: string;
  readonly plan: CloudPlanId;
  readonly status: CloudSubscriptionStatus;
  readonly seatLimit: number | null;
  readonly trialEndsAt: string | null;
  readonly currentPeriodEnd: string | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly billingProvider: string | null;
  readonly providerCustomerId: string | null;
  readonly providerSubscriptionId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Public/control-plane desk DTO. Strictly omits internal `tenant_id`. */
export interface CloudDeskDto {
  readonly id: string;
  readonly accountId: string;
  readonly deskSlug: string;
  readonly displayName: string | null;
  readonly status: CloudDeskStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Account DTO enriched with subscription, evaluated entitlements, and owned desks (no `tenant_id`). */
export interface CloudAccountWithSubscriptionDto extends CloudAccountDto {
  readonly subscription: CloudSubscriptionDto;
  readonly entitlements: CloudEntitlements;
  readonly desks: readonly CloudDeskDto[];
}

/**
 * Internal server-side routing resolution returned ONLY by `resolveDeskRuntime`.
 * Includes internal `tenantId` for PostgreSQL RLS scoping; never serialize into HTTP/MCP responses.
 */
export interface CloudDeskRuntimeResolution {
  readonly tenantId: string;
  readonly deskSlug: string;
  readonly accountId: string;
  readonly deskId: string;
  readonly deskStatus: CloudDeskStatus;
  readonly plan: CloudPlanId;
  readonly subscriptionStatus: CloudSubscriptionStatus;
  readonly entitlements: CloudEntitlements;
}

export interface SignupCloudAccountInput {
  readonly email: string;
  readonly externalUserId?: string | null;
  readonly displayName?: string | null;
  readonly plan?: CloudPlanId;
  readonly status?: CloudSubscriptionStatus;
  readonly seatLimit?: number | null;
  readonly trialEndsAt?: string | null;
  readonly currentPeriodEnd?: string | null;
  readonly cancelAtPeriodEnd?: boolean;
  readonly billingProvider?: string | null;
  readonly providerCustomerId?: string | null;
  readonly providerSubscriptionId?: string | null;
  readonly deskSlug?: string;
  readonly deskDisplayName?: string | null;
}

export interface SignupCloudAccountResult {
  readonly account: CloudAccountWithSubscriptionDto;
  readonly desk?: CloudDeskDto;
}

export interface CreateCloudDeskInput {
  readonly accountId: string;
  readonly deskSlug: string;
  readonly displayName?: string | null;
}

export interface UpdateCloudPlanInput {
  readonly accountId: string;
  readonly plan: CloudPlanId;
  readonly status?: CloudSubscriptionStatus;
  readonly seatLimit?: number | null;
  readonly trialEndsAt?: string | null;
  readonly currentPeriodEnd?: string | null;
  readonly cancelAtPeriodEnd?: boolean;
  readonly billingProvider?: string | null;
  readonly providerCustomerId?: string | null;
  readonly providerSubscriptionId?: string | null;
}

export interface UpdateCloudDeskStatusInput {
  readonly accountId: string;
  readonly deskSlug: string;
  readonly status: CloudDeskStatus;
}

export interface BillingEventApplyContext {
  readonly controlPlane: CloudControlPlane;
  setAccountId(accountId: string | null): void;
}

export interface RecordAndApplyBillingEventInput<T = void> {
  readonly provider: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly accountId?: string | null;
  readonly payloadSha256: string;
  readonly apply: (ctx: BillingEventApplyContext) => Promise<T>;
}

export interface RecordAndApplyBillingEventResult<T = void> {
  readonly duplicate: boolean;
  readonly result?: T;
}

export interface CloudControlPlane {
  signupAccount(input: SignupCloudAccountInput): Promise<SignupCloudAccountResult>;
  createDesk(input: CreateCloudDeskInput): Promise<CloudDeskDto>;
  getAccount(accountId: string): Promise<CloudAccountWithSubscriptionDto | null>;
  getAccountByEmail(email: string): Promise<CloudAccountWithSubscriptionDto | null>;
  getAccountByProviderCustomerId(
    providerCustomerId: string,
  ): Promise<CloudAccountWithSubscriptionDto | null>;
  getAccountByProviderSubscriptionId(
    providerSubscriptionId: string,
  ): Promise<CloudAccountWithSubscriptionDto | null>;
  listDesksForAccount(accountId: string): Promise<CloudDeskDto[]>;
  updatePlan(input: UpdateCloudPlanInput): Promise<CloudAccountWithSubscriptionDto>;
  updateDeskStatus(input: UpdateCloudDeskStatusInput): Promise<CloudDeskDto>;
  resolveDeskRuntime(deskSlug: string): Promise<CloudDeskRuntimeResolution | null>;
  recordAndApplyBillingEvent<T = void>(
    input: RecordAndApplyBillingEventInput<T>,
  ): Promise<RecordAndApplyBillingEventResult<T>>;
  hasProcessedBillingEvent(provider: string, eventId: string): Promise<boolean>;
}

export interface CreateCloudControlPlaneOptions {
  /** PostgreSQL storage handle opened with `tenantId: null`. */
  readonly storage: Storage;
  readonly clock?: Clock;
}

interface CloudAccountRow {
  id: string;
  email: string;
  external_user_id: string | null;
  display_name: string | null;
  created_at: string;
  updated_at: string;
}

interface CloudSubscriptionRow {
  id: string;
  account_id: string;
  plan: string;
  status: string;
  seat_limit: number | null;
  trial_ends_at: string | null;
  current_period_end: string | null;
  cancel_at_period_end: number;
  billing_provider: string | null;
  provider_customer_id: string | null;
  provider_subscription_id: string | null;
  created_at: string;
  updated_at: string;
}

interface CloudDeskRow {
  id: string;
  account_id: string;
  desk_slug: string;
  display_name: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

interface CloudDeskRuntimeRow {
  tenant_id: string;
  desk_slug: string;
  account_id: string;
  desk_id: string;
  desk_status: string;
  plan: string;
  subscription_status: string;
  seat_limit: number | null;
  trial_ends_at: string | null;
}

function isPgUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === PG_UNIQUE_VIOLATION
  );
}

function normalizeEmail(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 320 || !EMAIL_RE.test(normalized)) {
    throw new LoredeskError("INVALID_INPUT", "Invalid account email address.");
  }
  return normalized;
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function validateSeatLimit(seatLimit: number | null | undefined): number | null {
  if (seatLimit === undefined || seatLimit === null) return null;
  if (!Number.isSafeInteger(seatLimit) || seatLimit < 1) {
    throw new LoredeskError("INVALID_INPUT", "seatLimit must be null or a positive integer.");
  }
  return seatLimit;
}

function validateDeskSlugStrict(raw: string): string {
  const parsed = parseDeskSlug(raw);
  if (parsed === null) {
    throw new LoredeskError(
      "INVALID_INPUT",
      "Invalid deskSlug: expected 1-63 lowercase ASCII letters, digits, or internal hyphens.",
    );
  }
  return parsed;
}

function mapAccountRow(row: CloudAccountRow): CloudAccountDto {
  return {
    id: row.id,
    email: row.email,
    externalUserId: row.external_user_id,
    displayName: row.display_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSubscriptionRow(row: CloudSubscriptionRow): CloudSubscriptionDto {
  if (!isCloudPlanId(row.plan)) {
    throw new LoredeskError("INVALID_INPUT", `Unexpected subscription plan: ${row.plan}`);
  }
  if (!isCloudSubscriptionStatus(row.status)) {
    throw new LoredeskError("INVALID_INPUT", `Unexpected subscription status: ${row.status}`);
  }
  return {
    id: row.id,
    accountId: row.account_id,
    plan: row.plan,
    status: row.status,
    seatLimit: row.seat_limit,
    trialEndsAt: row.trial_ends_at,
    currentPeriodEnd: row.current_period_end,
    cancelAtPeriodEnd: row.cancel_at_period_end === 1,
    billingProvider: row.billing_provider,
    providerCustomerId: row.provider_customer_id,
    providerSubscriptionId: row.provider_subscription_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapDeskRow(row: CloudDeskRow): CloudDeskDto {
  if (!isCloudDeskStatus(row.status)) {
    throw new LoredeskError("INVALID_INPUT", `Unexpected desk status: ${row.status}`);
  }
  return {
    id: row.id,
    accountId: row.account_id,
    deskSlug: row.desk_slug,
    displayName: row.display_name,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildControlPlaneImpl(
  runTx: <T>(fn: (tx: Storage) => Promise<T>) => Promise<T>,
  clock: Clock,
): CloudControlPlane {
  async function loadAccountWithSubscription(
    tx: Storage,
    accountRow: CloudAccountRow | undefined,
  ): Promise<CloudAccountWithSubscriptionDto | null> {
    if (!accountRow) return null;

    const subRow = await tx.get<CloudSubscriptionRow>(
      `SELECT id, account_id, plan, status, seat_limit, trial_ends_at, current_period_end,
              cancel_at_period_end, billing_provider, provider_customer_id, provider_subscription_id,
              created_at, updated_at
       FROM cloud_subscriptions
       WHERE account_id = ?`,
      [accountRow.id],
    );
    if (!subRow) {
      throw new LoredeskError("NOT_FOUND", `Subscription missing for account ${accountRow.id}.`);
    }

    const deskRows = await tx.all<CloudDeskRow>(
      `SELECT id, account_id, desk_slug, display_name, status, created_at, updated_at
       FROM cloud_desks
       WHERE account_id = ?
       ORDER BY created_at ASC, desk_slug ASC`,
      [accountRow.id],
    );

    const account = mapAccountRow(accountRow);
    const subscription = mapSubscriptionRow(subRow);
    const entitlements = resolveCloudEntitlements({
      plan: subscription.plan,
      status: subscription.status,
      seatLimit: subscription.seatLimit,
      trialEndsAt: subscription.trialEndsAt,
      now: clock.now(),
    });
    const desks = deskRows.map(mapDeskRow);

    return {
      ...account,
      subscription,
      entitlements,
      desks,
    };
  }

  return {
    async signupAccount(input: SignupCloudAccountInput): Promise<SignupCloudAccountResult> {
      const email = normalizeEmail(input.email);
      const externalUserId = normalizeOptionalString(input.externalUserId);
      const displayName = normalizeOptionalString(input.displayName);
      const plan: CloudPlanId = input.plan ?? "starter";
      if (!isCloudPlanId(plan)) {
        throw new LoredeskError("INVALID_INPUT", `Invalid plan: ${String(input.plan)}`);
      }
      const status: CloudSubscriptionStatus = input.status ?? "active";
      if (!isCloudSubscriptionStatus(status)) {
        throw new LoredeskError("INVALID_INPUT", `Invalid status: ${String(input.status)}`);
      }
      const seatLimit = validateSeatLimit(input.seatLimit);
      const trialEndsAt = normalizeOptionalString(input.trialEndsAt);
      const currentPeriodEnd = normalizeOptionalString(input.currentPeriodEnd);
      const cancelAtPeriodEnd = input.cancelAtPeriodEnd ? 1 : 0;
      const billingProvider = normalizeOptionalString(input.billingProvider);
      const providerCustomerId = normalizeOptionalString(input.providerCustomerId);
      const providerSubscriptionId = normalizeOptionalString(input.providerSubscriptionId);
      const deskSlug =
        input.deskSlug !== undefined ? validateDeskSlugStrict(input.deskSlug) : undefined;
      const deskDisplayName = normalizeOptionalString(input.deskDisplayName);

      try {
        return await runTx(async (tx) => {
          const now = clock.now();
          const accountId = `acct_${randomBytes(12).toString("hex")}`;
          const subscriptionId = `sub_${randomBytes(12).toString("hex")}`;

          await tx.run(
            `INSERT INTO cloud_accounts (id, email, external_user_id, display_name, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [accountId, email, externalUserId, displayName, now, now],
          );

          await tx.run(
            `INSERT INTO cloud_subscriptions (
               id, account_id, plan, status, seat_limit, trial_ends_at, current_period_end,
               cancel_at_period_end, billing_provider, provider_customer_id, provider_subscription_id,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              subscriptionId,
              accountId,
              plan,
              status,
              seatLimit,
              trialEndsAt,
              currentPeriodEnd,
              cancelAtPeriodEnd,
              billingProvider,
              providerCustomerId,
              providerSubscriptionId,
              now,
              now,
            ],
          );

          let createdDesk: CloudDeskDto | undefined;
          if (deskSlug !== undefined) {
            const deskId = `cdesk_${randomBytes(12).toString("hex")}`;
            const tenantId = `tnt_${randomBytes(16).toString("hex")}`;
            await tx.run(
              `INSERT INTO cloud_desks (
                 id, account_id, desk_slug, tenant_id, display_name, status, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
              [deskId, accountId, deskSlug, tenantId, deskDisplayName, now, now],
            );
            createdDesk = {
              id: deskId,
              accountId,
              deskSlug,
              displayName: deskDisplayName,
              status: "active",
              createdAt: now,
              updatedAt: now,
            };
          }

          const accountRow = await tx.get<CloudAccountRow>(
            `SELECT id, email, external_user_id, display_name, created_at, updated_at
             FROM cloud_accounts
             WHERE id = ?`,
            [accountId],
          );
          const account = await loadAccountWithSubscription(tx, accountRow);
          if (!account) {
            throw new LoredeskError("NOT_FOUND", "Failed to load newly created account.");
          }

          return createdDesk !== undefined ? { account, desk: createdDesk } : { account };
        });
      } catch (error) {
        if (isPgUniqueViolation(error)) {
          throw new LoredeskError(
            "VERSION_CONFLICT",
            "Account email, external user ID, provider ID, or desk slug already exists.",
          );
        }
        throw error;
      }
    },

    async createDesk(input: CreateCloudDeskInput): Promise<CloudDeskDto> {
      const accountId = input.accountId.trim();
      if (accountId === "") {
        throw new LoredeskError("INVALID_INPUT", "accountId is required.");
      }
      const deskSlug = validateDeskSlugStrict(input.deskSlug);
      const displayName = normalizeOptionalString(input.displayName);

      try {
        return await runTx(async (tx) => {
          const existingAccount = await tx.get<{ id: string }>(
            "SELECT id FROM cloud_accounts WHERE id = ?",
            [accountId],
          );
          if (!existingAccount) {
            throw new LoredeskError("NOT_FOUND", `Account not found: ${accountId}`);
          }

          const now = clock.now();
          const deskId = `cdesk_${randomBytes(12).toString("hex")}`;
          const tenantId = `tnt_${randomBytes(16).toString("hex")}`;

          await tx.run(
            `INSERT INTO cloud_desks (
               id, account_id, desk_slug, tenant_id, display_name, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
            [deskId, accountId, deskSlug, tenantId, displayName, now, now],
          );

          return {
            id: deskId,
            accountId,
            deskSlug,
            displayName,
            status: "active",
            createdAt: now,
            updatedAt: now,
          };
        });
      } catch (error) {
        if (isPgUniqueViolation(error)) {
          throw new LoredeskError("VERSION_CONFLICT", `Desk slug already exists: ${deskSlug}`);
        }
        throw error;
      }
    },

    async getAccount(accountId: string): Promise<CloudAccountWithSubscriptionDto | null> {
      const id = accountId.trim();
      if (id === "") return null;
      return runTx(async (tx) => {
        const row = await tx.get<CloudAccountRow>(
          `SELECT id, email, external_user_id, display_name, created_at, updated_at
           FROM cloud_accounts
           WHERE id = ?`,
          [id],
        );
        return loadAccountWithSubscription(tx, row);
      });
    },

    async getAccountByEmail(email: string): Promise<CloudAccountWithSubscriptionDto | null> {
      const normalized = email.trim().toLowerCase();
      if (normalized === "") return null;
      return runTx(async (tx) => {
        const row = await tx.get<CloudAccountRow>(
          `SELECT id, email, external_user_id, display_name, created_at, updated_at
           FROM cloud_accounts
           WHERE email = ?`,
          [normalized],
        );
        return loadAccountWithSubscription(tx, row);
      });
    },

    async getAccountByProviderCustomerId(
      providerCustomerId: string,
    ): Promise<CloudAccountWithSubscriptionDto | null> {
      const cid = providerCustomerId.trim();
      if (cid === "") return null;
      return runTx(async (tx) => {
        const row = await tx.get<CloudAccountRow>(
          `SELECT a.id, a.email, a.external_user_id, a.display_name, a.created_at, a.updated_at
           FROM cloud_accounts a
           JOIN cloud_subscriptions s ON s.account_id = a.id
           WHERE s.provider_customer_id = ?`,
          [cid],
        );
        return loadAccountWithSubscription(tx, row);
      });
    },

    async getAccountByProviderSubscriptionId(
      providerSubscriptionId: string,
    ): Promise<CloudAccountWithSubscriptionDto | null> {
      const sid = providerSubscriptionId.trim();
      if (sid === "") return null;
      return runTx(async (tx) => {
        const row = await tx.get<CloudAccountRow>(
          `SELECT a.id, a.email, a.external_user_id, a.display_name, a.created_at, a.updated_at
           FROM cloud_accounts a
           JOIN cloud_subscriptions s ON s.account_id = a.id
           WHERE s.provider_subscription_id = ?`,
          [sid],
        );
        return loadAccountWithSubscription(tx, row);
      });
    },

    async listDesksForAccount(accountId: string): Promise<CloudDeskDto[]> {
      const id = accountId.trim();
      if (id === "") return [];
      return runTx(async (tx) => {
        const rows = await tx.all<CloudDeskRow>(
          `SELECT id, account_id, desk_slug, display_name, status, created_at, updated_at
           FROM cloud_desks
           WHERE account_id = ?
           ORDER BY created_at ASC, desk_slug ASC`,
          [id],
        );
        return rows.map(mapDeskRow);
      });
    },

    async updatePlan(input: UpdateCloudPlanInput): Promise<CloudAccountWithSubscriptionDto> {
      const accountId = input.accountId.trim();
      if (accountId === "") {
        throw new LoredeskError("INVALID_INPUT", "accountId is required.");
      }
      if (!isCloudPlanId(input.plan)) {
        throw new LoredeskError("INVALID_INPUT", `Invalid plan: ${String(input.plan)}`);
      }
      if (input.status !== undefined && !isCloudSubscriptionStatus(input.status)) {
        throw new LoredeskError("INVALID_INPUT", `Invalid status: ${String(input.status)}`);
      }
      const validatedSeatLimit =
        input.seatLimit !== undefined ? validateSeatLimit(input.seatLimit) : undefined;

      try {
        return await runTx(async (tx) => {
          const existing = await tx.get<CloudSubscriptionRow>(
            `SELECT id, account_id, plan, status, seat_limit, trial_ends_at, current_period_end,
                    cancel_at_period_end, billing_provider, provider_customer_id, provider_subscription_id,
                    created_at, updated_at
             FROM cloud_subscriptions
             WHERE account_id = ?`,
            [accountId],
          );
          if (!existing) {
            throw new LoredeskError("NOT_FOUND", `Account not found: ${accountId}`);
          }

          const nextStatus = input.status ?? (existing.status as CloudSubscriptionStatus);
          const nextSeatLimit =
            validatedSeatLimit !== undefined ? validatedSeatLimit : existing.seat_limit;
          const nextTrialEndsAt =
            input.trialEndsAt !== undefined
              ? normalizeOptionalString(input.trialEndsAt)
              : existing.trial_ends_at;
          const nextCurrentPeriodEnd =
            input.currentPeriodEnd !== undefined
              ? normalizeOptionalString(input.currentPeriodEnd)
              : existing.current_period_end;
          const nextCancelAtPeriodEnd =
            input.cancelAtPeriodEnd !== undefined
              ? input.cancelAtPeriodEnd
                ? 1
                : 0
              : existing.cancel_at_period_end;
          const nextBillingProvider =
            input.billingProvider !== undefined
              ? normalizeOptionalString(input.billingProvider)
              : existing.billing_provider;
          const nextProviderCustomerId =
            input.providerCustomerId !== undefined
              ? normalizeOptionalString(input.providerCustomerId)
              : existing.provider_customer_id;
          const nextProviderSubscriptionId =
            input.providerSubscriptionId !== undefined
              ? normalizeOptionalString(input.providerSubscriptionId)
              : existing.provider_subscription_id;
          const now = clock.now();

          await tx.run(
            `UPDATE cloud_subscriptions
             SET plan = ?,
                 status = ?,
                 seat_limit = ?,
                 trial_ends_at = ?,
                 current_period_end = ?,
                 cancel_at_period_end = ?,
                 billing_provider = ?,
                 provider_customer_id = ?,
                 provider_subscription_id = ?,
                 updated_at = ?
             WHERE account_id = ?`,
            [
              input.plan,
              nextStatus,
              nextSeatLimit,
              nextTrialEndsAt,
              nextCurrentPeriodEnd,
              nextCancelAtPeriodEnd,
              nextBillingProvider,
              nextProviderCustomerId,
              nextProviderSubscriptionId,
              now,
              accountId,
            ],
          );

          const accountRow = await tx.get<CloudAccountRow>(
            `SELECT id, email, external_user_id, display_name, created_at, updated_at
             FROM cloud_accounts
             WHERE id = ?`,
            [accountId],
          );
          const updated = await loadAccountWithSubscription(tx, accountRow);
          if (!updated) {
            throw new LoredeskError("NOT_FOUND", `Account not found: ${accountId}`);
          }
          return updated;
        });
      } catch (error) {
        if (isPgUniqueViolation(error)) {
          throw new LoredeskError(
            "VERSION_CONFLICT",
            "Billing provider customer ID or subscription ID is already linked to another account.",
          );
        }
        throw error;
      }
    },

    async updateDeskStatus(input: UpdateCloudDeskStatusInput): Promise<CloudDeskDto> {
      const accountId = input.accountId.trim();
      if (accountId === "") {
        throw new LoredeskError("INVALID_INPUT", "accountId is required.");
      }
      const deskSlug = validateDeskSlugStrict(input.deskSlug);
      if (!isCloudDeskStatus(input.status)) {
        throw new LoredeskError("INVALID_INPUT", `Invalid desk status: ${String(input.status)}`);
      }

      return runTx(async (tx) => {
        const now = clock.now();
        const result = await tx.run(
          `UPDATE cloud_desks
           SET status = ?, updated_at = ?
           WHERE account_id = ? AND desk_slug = ?`,
          [input.status, now, accountId, deskSlug],
        );
        if (result.changes !== 1) {
          throw new LoredeskError("NOT_FOUND", `Desk not found for account: ${deskSlug}`);
        }
        const row = await tx.get<CloudDeskRow>(
          `SELECT id, account_id, desk_slug, display_name, status, created_at, updated_at
           FROM cloud_desks
           WHERE account_id = ? AND desk_slug = ?`,
          [accountId, deskSlug],
        );
        if (!row) {
          throw new LoredeskError("NOT_FOUND", `Desk not found for account: ${deskSlug}`);
        }
        return mapDeskRow(row);
      });
    },

    async resolveDeskRuntime(deskSlug: string): Promise<CloudDeskRuntimeResolution | null> {
      const normalized = parseDeskSlug(deskSlug.trim().toLowerCase());
      if (normalized === null) {
        return null;
      }
      return runTx(async (tx) => {
        const row = await tx.get<CloudDeskRuntimeRow>(
          `SELECT d.tenant_id, d.desk_slug, d.account_id, d.id AS desk_id, d.status AS desk_status,
                  s.plan, s.status AS subscription_status, s.seat_limit, s.trial_ends_at
           FROM cloud_desks d
           JOIN cloud_subscriptions s ON s.account_id = d.account_id
           WHERE d.desk_slug = ?`,
          [normalized],
        );
        if (!row) return null;
        if (
          !isCloudDeskStatus(row.desk_status) ||
          !isCloudPlanId(row.plan) ||
          !isCloudSubscriptionStatus(row.subscription_status)
        ) {
          throw new LoredeskError(
            "INVALID_INPUT",
            "Corrupt control-plane desk or subscription row.",
          );
        }
        const entitlements = resolveCloudEntitlements({
          plan: row.plan,
          status: row.subscription_status,
          seatLimit: row.seat_limit,
          trialEndsAt: row.trial_ends_at,
          now: clock.now(),
        });
        return {
          tenantId: row.tenant_id,
          deskSlug: row.desk_slug,
          accountId: row.account_id,
          deskId: row.desk_id,
          deskStatus: row.desk_status,
          plan: row.plan,
          subscriptionStatus: row.subscription_status,
          entitlements,
        };
      });
    },

    async recordAndApplyBillingEvent<T = void>(
      input: RecordAndApplyBillingEventInput<T>,
    ): Promise<RecordAndApplyBillingEventResult<T>> {
      const provider = input.provider.trim();
      const eventId = input.eventId.trim();
      const eventType = input.eventType.trim();
      const payloadSha256 = input.payloadSha256.trim();
      if (!provider || !eventId || !eventType || !payloadSha256) {
        throw new LoredeskError(
          "INVALID_INPUT",
          "provider, eventId, eventType, and payloadSha256 are required.",
        );
      }

      return runTx(async (tx) => {
        const now = clock.now();
        const initialAccountId = normalizeOptionalString(input.accountId);

        // Explicit RETURNING event_id avoids PostgresStorage's speculative RETURNING id probe.
        const inserted = await tx.run(
          `INSERT INTO cloud_billing_events (
             provider, event_id, event_type, account_id, payload_sha256, processed_at
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (provider, event_id) DO NOTHING
           RETURNING event_id`,
          [provider, eventId, eventType, initialAccountId, payloadSha256, now],
        );
        if (inserted.changes === 0) {
          return { duplicate: true };
        }

        let resolvedAccountId: string | null = initialAccountId;
        const txControlPlane = buildControlPlaneImpl((fn) => fn(tx), clock);
        const result = await input.apply({
          controlPlane: txControlPlane,
          setAccountId(accountId: string | null) {
            resolvedAccountId = normalizeOptionalString(accountId);
          },
        });

        if (resolvedAccountId !== initialAccountId) {
          await tx.run(
            `UPDATE cloud_billing_events
             SET account_id = ?
             WHERE provider = ? AND event_id = ?`,
            [resolvedAccountId, provider, eventId],
          );
        }

        return { duplicate: false, result };
      });
    },

    async hasProcessedBillingEvent(provider: string, eventId: string): Promise<boolean> {
      const p = provider.trim();
      const id = eventId.trim();
      if (!p || !id) return false;
      return runTx(async (tx) => {
        const row = await tx.get<{ found: number }>(
          `SELECT 1 AS found
           FROM cloud_billing_events
           WHERE provider = ? AND event_id = ?`,
          [p, id],
        );
        return row !== undefined;
      });
    },
  };
}

/**
 * Creates a PostgreSQL Cloud control-plane service.
 *
 * Every query runs inside a transaction that verifies `app.tenant_id` is unset and sets
 * transaction-local `app.control_plane = '1'`, matching `020_cloud_plans.sql`'s RLS policy.
 */
export function createCloudControlPlane(
  options: CreateCloudControlPlaneOptions,
): CloudControlPlane {
  const { storage, clock = systemClock } = options;

  async function withControlPlaneTx<T>(fn: (tx: Storage) => Promise<T>): Promise<T> {
    if (storage.dialect !== "postgres") {
      throw new LoredeskError("INVALID_INPUT", "Cloud control plane requires PostgreSQL storage.");
    }
    return storage.transaction(async (tx) => {
      const tenantCheck = await tx.get<{ tenant_id: string | null }>(
        "SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant_id",
      );
      if (tenantCheck?.tenant_id) {
        throw new LoredeskError(
          "FORBIDDEN",
          "Cloud control plane cannot execute inside a tenant-scoped session.",
        );
      }
      await tx.get("SELECT set_config('app.control_plane', '1', true)");
      return fn(tx);
    });
  }

  return buildControlPlaneImpl(withControlPlaneTx, clock);
}

export interface CreateControlPlaneDeskResolverOptions {
  readonly storageFactory: (config: WorkerControlPlaneStorageConfig) => Storage;
  readonly clock?: Clock;
  readonly connectionTimeoutMillis?: number;
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
}

/**
 * Creates a short-lived per-request desk runtime resolver backed by the PostgreSQL control plane.
 * Always opens a `tenantId: null` handle (`max: 1`, `idleTimeoutMillis: 0`) and closes it in `finally`.
 */
export function createControlPlaneDeskResolver(
  options: CreateControlPlaneDeskResolverOptions,
): (
  deskSlug: string,
  request: Request,
  env: WorkerEnv,
) => Promise<CloudDeskRuntimeResolution | null> {
  return async (
    deskSlug: string,
    _request: Request,
    env: WorkerEnv,
  ): Promise<CloudDeskRuntimeResolution | null> => {
    const connectionString =
      env.HYPERDRIVE?.connectionString?.trim() || env.LOREDESK_DATABASE_URL?.trim();
    if (!connectionString) {
      throw new Error("PostgreSQL connection string (HYPERDRIVE binding) is not configured.");
    }
    const schema = env.LOREDESK_POSTGRES_SCHEMA?.trim() || undefined;
    const storage = options.storageFactory({
      connectionString,
      tenantId: null,
      max: 1,
      idleTimeoutMillis: 0,
      connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
      ...(schema !== undefined ? { schema } : {}),
      ...(options.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {}),
      ...(options.statementTimeoutMs !== undefined
        ? { statementTimeoutMs: options.statementTimeoutMs }
        : {}),
    });
    let failed = false;
    try {
      const controlPlane = createCloudControlPlane({
        storage,
        ...(options.clock !== undefined ? { clock: options.clock } : {}),
      });
      return await controlPlane.resolveDeskRuntime(deskSlug);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (failed) {
        await storage.close().catch(() => {});
      } else {
        await storage.close();
      }
    }
  };
}
