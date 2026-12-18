/** Supported Loredesk Cloud plan tiers (no prices or billing amounts are hardcoded here). */
export const CLOUD_PLANS = ["starter", "premium", "team", "enterprise"] as const;
export type CloudPlanId = (typeof CLOUD_PLANS)[number];

/** Supported Cloud subscription lifecycle statuses. */
export const CLOUD_SUBSCRIPTION_STATUSES = [
  "trialing",
  "active",
  "past_due",
  "canceled",
  "suspended",
] as const;
export type CloudSubscriptionStatus = (typeof CLOUD_SUBSCRIPTION_STATUSES)[number];

/** Supported Cloud desk lifecycle statuses. */
export const CLOUD_DESK_STATUSES = ["active", "suspended", "archived"] as const;
export type CloudDeskStatus = (typeof CLOUD_DESK_STATUSES)[number];

/** Server-side entitlement flags evaluated from plan tier and subscription status. */
export const CLOUD_ENTITLEMENT_KEYS = [
  "hostedSleep",
  "pgvector",
  "sharedTeamAccess",
  "customAgreement",
] as const;
export type CloudEntitlementKey = (typeof CLOUD_ENTITLEMENT_KEYS)[number];

export interface CloudPlanCapabilities {
  readonly hostedSleep: boolean;
  readonly pgvector: boolean;
  readonly sharedTeamAccess: boolean;
  readonly customAgreement: boolean;
}

export const CLOUD_PLAN_CAPABILITIES: Readonly<Record<CloudPlanId, CloudPlanCapabilities>> = {
  starter: {
    hostedSleep: false,
    pgvector: false,
    sharedTeamAccess: false,
    customAgreement: false,
  },
  premium: {
    hostedSleep: true,
    pgvector: true,
    sharedTeamAccess: false,
    customAgreement: false,
  },
  team: {
    hostedSleep: true,
    pgvector: true,
    sharedTeamAccess: true,
    customAgreement: false,
  },
  enterprise: {
    hostedSleep: true,
    pgvector: true,
    sharedTeamAccess: true,
    customAgreement: true,
  },
};

const MINIMUM_PLAN_FOR_ENTITLEMENT: Readonly<Record<CloudEntitlementKey, CloudPlanId>> = {
  hostedSleep: "premium",
  pgvector: "premium",
  sharedTeamAccess: "team",
  customAgreement: "enterprise",
};

const PLAN_SET: ReadonlySet<string> = new Set(CLOUD_PLANS);
const SUBSCRIPTION_STATUS_SET: ReadonlySet<string> = new Set(CLOUD_SUBSCRIPTION_STATUSES);
const DESK_STATUS_SET: ReadonlySet<string> = new Set(CLOUD_DESK_STATUSES);

export function isCloudPlanId(value: unknown): value is CloudPlanId {
  return typeof value === "string" && PLAN_SET.has(value);
}

export function isCloudSubscriptionStatus(value: unknown): value is CloudSubscriptionStatus {
  return typeof value === "string" && SUBSCRIPTION_STATUS_SET.has(value);
}

export function isCloudDeskStatus(value: unknown): value is CloudDeskStatus {
  return typeof value === "string" && DESK_STATUS_SET.has(value);
}

export interface ResolveCloudEntitlementsInput {
  readonly plan: CloudPlanId;
  readonly status: CloudSubscriptionStatus;
  readonly seatLimit?: number | null;
  readonly trialEndsAt?: string | null;
  /** Reference instant as ISO 8601 string or epoch milliseconds (defaults to `Date.now()`). */
  readonly now?: string | number;
}

export interface CloudEntitlements extends CloudPlanCapabilities {
  readonly plan: CloudPlanId;
  readonly effectivePlan: CloudPlanId;
  readonly status: CloudSubscriptionStatus;
  readonly deskAccessible: boolean;
  readonly trialExpired: boolean;
  readonly seatLimit: number | null;
}

export type CloudEntitlementErrorCode = "ACCOUNT_SUSPENDED" | "PLAN_UPGRADE_REQUIRED";

export interface CloudEntitlementErrorOptions {
  readonly status: 402 | 403;
  readonly code: CloudEntitlementErrorCode;
  readonly message: string;
  readonly feature?: CloudEntitlementKey;
  readonly requiredPlan?: CloudPlanId;
}

/** Error thrown when a Cloud request violates server-side plan or account entitlements. */
export class CloudEntitlementError extends Error {
  readonly status: 402 | 403;
  readonly code: CloudEntitlementErrorCode;
  readonly feature?: CloudEntitlementKey;
  readonly requiredPlan?: CloudPlanId;

  constructor(options: CloudEntitlementErrorOptions) {
    super(options.message);
    this.name = "CloudEntitlementError";
    this.status = options.status;
    this.code = options.code;
    if (options.feature !== undefined) {
      this.feature = options.feature;
    }
    if (options.requiredPlan !== undefined) {
      this.requiredPlan = options.requiredPlan;
    }
  }
}

export interface SeatLimitCheckResult {
  readonly allowed: boolean;
  readonly seatLimit: number | null;
  readonly activeMemberCount: number;
}

function normalizeSeatLimit(seatLimit: number | null | undefined): number | null {
  if (seatLimit === undefined || seatLimit === null) {
    return null;
  }
  if (!Number.isSafeInteger(seatLimit) || seatLimit < 1) {
    throw new RangeError("seatLimit must be null or a positive integer.");
  }
  return seatLimit;
}

function resolveNowMs(now: string | number | undefined): number {
  if (now === undefined) return Date.now();
  if (typeof now === "number") return now;
  return Date.parse(now);
}

/**
 * Resolves effective server-side Cloud entitlements from subscription plan, status, and clock.
 *
 * Fail-closed semantics:
 * - `active`: grants the plan's full capability matrix; desk is accessible.
 * - `trialing`: grants the plan's capabilities while `trialEndsAt` is unset or strictly in the future;
 *   expired or malformed `trialEndsAt` drops paid features to `starter` while keeping desk data accessible.
 * - `past_due` / `canceled`: drops paid features to `starter` while keeping desk data accessible (no data loss).
 * - `suspended`: drops all paid features and blocks desk access (`deskAccessible: false`).
 */
export function resolveCloudEntitlements(input: ResolveCloudEntitlementsInput): CloudEntitlements {
  if (!isCloudPlanId(input.plan)) {
    throw new RangeError(`Unknown Cloud plan: ${String(input.plan)}`);
  }
  if (!isCloudSubscriptionStatus(input.status)) {
    throw new RangeError(`Unknown Cloud subscription status: ${String(input.status)}`);
  }

  const seatLimit = normalizeSeatLimit(input.seatLimit);
  const starterCaps = CLOUD_PLAN_CAPABILITIES.starter;

  if (input.status === "active") {
    const caps = CLOUD_PLAN_CAPABILITIES[input.plan];
    return {
      plan: input.plan,
      effectivePlan: input.plan,
      status: input.status,
      deskAccessible: true,
      trialExpired: false,
      seatLimit,
      ...caps,
    };
  }

  if (input.status === "trialing") {
    let trialExpired = false;
    if (input.trialEndsAt !== undefined && input.trialEndsAt !== null) {
      const trialEndMs = Date.parse(input.trialEndsAt);
      const nowMs = resolveNowMs(input.now);
      if (!Number.isFinite(trialEndMs) || !Number.isFinite(nowMs) || trialEndMs <= nowMs) {
        trialExpired = true;
      }
    }

    if (trialExpired) {
      return {
        plan: input.plan,
        effectivePlan: "starter",
        status: input.status,
        deskAccessible: true,
        trialExpired: true,
        seatLimit,
        ...starterCaps,
      };
    }

    const caps = CLOUD_PLAN_CAPABILITIES[input.plan];
    return {
      plan: input.plan,
      effectivePlan: input.plan,
      status: input.status,
      deskAccessible: true,
      trialExpired: false,
      seatLimit,
      ...caps,
    };
  }

  if (input.status === "suspended") {
    return {
      plan: input.plan,
      effectivePlan: "starter",
      status: input.status,
      deskAccessible: false,
      trialExpired: false,
      seatLimit,
      ...starterCaps,
    };
  }

  // past_due or canceled: fail closed on paid features without deleting or blocking starter desk data.
  return {
    plan: input.plan,
    effectivePlan: "starter",
    status: input.status,
    deskAccessible: true,
    trialExpired: false,
    seatLimit,
    ...starterCaps,
  };
}

/** Returns true iff the account is accessible and has the requested capability enabled. */
export function hasCloudEntitlement(
  entitlements: CloudEntitlements,
  feature: CloudEntitlementKey,
): boolean {
  return entitlements.deskAccessible && entitlements[feature];
}

/** Throws `CloudEntitlementError` if the account is suspended or lacks `feature`. */
export function assertCloudEntitlement(
  entitlements: CloudEntitlements,
  feature: CloudEntitlementKey,
): void {
  if (!entitlements.deskAccessible) {
    throw new CloudEntitlementError({
      status: 402,
      code: "ACCOUNT_SUSPENDED",
      message: "This Cloud account is suspended. Restore billing status to regain access.",
      feature,
    });
  }
  if (!entitlements[feature]) {
    const requiredPlan = MINIMUM_PLAN_FOR_ENTITLEMENT[feature];
    throw new CloudEntitlementError({
      status: 402,
      code: "PLAN_UPGRADE_REQUIRED",
      message: `Feature '${feature}' requires the '${requiredPlan}' plan or higher.`,
      feature,
      requiredPlan,
    });
  }
}

/**
 * Server-side HTTP guard returning `null` when `feature` is entitled, or a 402/403 JSON Response
 * with `{ error: { code, message } }` (never leaking `tenant_id`).
 */
export function requireEntitlement(
  entitlements: CloudEntitlements,
  feature: CloudEntitlementKey,
): Response | null {
  try {
    assertCloudEntitlement(entitlements, feature);
    return null;
  } catch (error) {
    if (error instanceof CloudEntitlementError) {
      return Response.json(
        { error: { code: error.code, message: error.message } },
        { status: error.status },
      );
    }
    throw error;
  }
}

/**
 * Checks whether `activeMemberCount` fits within the account's effective seat limit.
 * Single-user tiers (where `sharedTeamAccess` is false) cap at 1 seat.
 */
export function checkSeatLimit(
  entitlements: CloudEntitlements,
  activeMemberCount: number,
): SeatLimitCheckResult {
  if (!Number.isSafeInteger(activeMemberCount) || activeMemberCount < 0) {
    throw new RangeError("activeMemberCount must be a non-negative integer.");
  }

  if (!entitlements.deskAccessible) {
    return {
      allowed: false,
      seatLimit: entitlements.seatLimit,
      activeMemberCount,
    };
  }

  if (!entitlements.sharedTeamAccess) {
    return {
      allowed: activeMemberCount <= 1,
      seatLimit: 1,
      activeMemberCount,
    };
  }

  const limit = entitlements.seatLimit;
  return {
    allowed: limit === null || activeMemberCount <= limit,
    seatLimit: limit,
    activeMemberCount,
  };
}
