import { describe, expect, it } from "vitest";
import {
  assertCloudEntitlement,
  CLOUD_DESK_STATUSES,
  CLOUD_ENTITLEMENT_KEYS,
  CLOUD_PLAN_CAPABILITIES,
  CLOUD_PLANS,
  CLOUD_SUBSCRIPTION_STATUSES,
  CloudEntitlementError,
  checkSeatLimit,
  hasCloudEntitlement,
  isCloudDeskStatus,
  isCloudPlanId,
  isCloudSubscriptionStatus,
  requireEntitlement,
  resolveCloudEntitlements,
} from "./plans.js";

describe("Cloud plans & server-side entitlements", () => {
  it("validates plan ids, subscription statuses, and desk statuses strictly", () => {
    expect(CLOUD_PLANS).toEqual(["starter", "premium", "team", "enterprise"]);
    expect(CLOUD_SUBSCRIPTION_STATUSES).toEqual([
      "trialing",
      "active",
      "past_due",
      "canceled",
      "suspended",
    ]);
    expect(CLOUD_DESK_STATUSES).toEqual(["active", "suspended", "archived"]);
    expect(CLOUD_ENTITLEMENT_KEYS).toEqual([
      "hostedSleep",
      "pgvector",
      "sharedTeamAccess",
      "customAgreement",
    ]);

    for (const plan of CLOUD_PLANS) {
      expect(isCloudPlanId(plan)).toBe(true);
    }
    expect(isCloudPlanId("free")).toBe(false);
    expect(isCloudPlanId("pro")).toBe(false);
    expect(isCloudPlanId("")).toBe(false);
    expect(isCloudPlanId(null)).toBe(false);

    for (const status of CLOUD_SUBSCRIPTION_STATUSES) {
      expect(isCloudSubscriptionStatus(status)).toBe(true);
    }
    expect(isCloudSubscriptionStatus("unpaid")).toBe(false);

    for (const status of CLOUD_DESK_STATUSES) {
      expect(isCloudDeskStatus(status)).toBe(true);
    }
    expect(isCloudDeskStatus("deleted")).toBe(false);
  });

  it("maps all 4 active plans to the exact server-side capability matrix", () => {
    expect(CLOUD_PLAN_CAPABILITIES).toEqual({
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
    });

    for (const plan of CLOUD_PLANS) {
      const ent = resolveCloudEntitlements({ plan, status: "active", seatLimit: null });
      expect(ent).toEqual({
        plan,
        effectivePlan: plan,
        status: "active",
        deskAccessible: true,
        trialExpired: false,
        seatLimit: null,
        ...CLOUD_PLAN_CAPABILITIES[plan],
      });
    }
  });

  it("handles trialing subscriptions and fails closed when trialEndsAt is expired or invalid", () => {
    const now = "2026-06-10T12:00:00.000Z";

    // Active trial (future end timestamp)
    const liveTrial = resolveCloudEntitlements({
      plan: "team",
      status: "trialing",
      seatLimit: 5,
      trialEndsAt: "2026-06-20T12:00:00.000Z",
      now,
    });
    expect(liveTrial).toMatchObject({
      plan: "team",
      effectivePlan: "team",
      status: "trialing",
      deskAccessible: true,
      trialExpired: false,
      seatLimit: 5,
      hostedSleep: true,
      pgvector: true,
      sharedTeamAccess: true,
      customAgreement: false,
    });

    // Open-ended trial (trialEndsAt null)
    const openTrial = resolveCloudEntitlements({
      plan: "premium",
      status: "trialing",
      trialEndsAt: null,
      now,
    });
    expect(openTrial.effectivePlan).toBe("premium");
    expect(openTrial.hostedSleep).toBe(true);
    expect(openTrial.trialExpired).toBe(false);

    // Exact boundary (trialEndsAt === now) -> expired, fail closed to starter capabilities
    const boundaryTrial = resolveCloudEntitlements({
      plan: "enterprise",
      status: "trialing",
      trialEndsAt: now,
      now,
    });
    expect(boundaryTrial).toMatchObject({
      plan: "enterprise",
      effectivePlan: "starter",
      status: "trialing",
      deskAccessible: true,
      trialExpired: true,
      hostedSleep: false,
      pgvector: false,
      sharedTeamAccess: false,
      customAgreement: false,
    });

    // Past trial end timestamp -> fail closed
    const expiredTrial = resolveCloudEntitlements({
      plan: "premium",
      status: "trialing",
      trialEndsAt: "2026-06-09T00:00:00.000Z",
      now,
    });
    expect(expiredTrial.effectivePlan).toBe("starter");
    expect(expiredTrial.trialExpired).toBe(true);
    expect(expiredTrial.deskAccessible).toBe(true);
    expect(expiredTrial.hostedSleep).toBe(false);
    expect(expiredTrial.pgvector).toBe(false);

    // Malformed trialEndsAt -> fail closed
    const badTimestampTrial = resolveCloudEntitlements({
      plan: "team",
      status: "trialing",
      trialEndsAt: "not-a-timestamp",
      now,
    });
    expect(badTimestampTrial.effectivePlan).toBe("starter");
    expect(badTimestampTrial.trialExpired).toBe(true);
    expect(badTimestampTrial.deskAccessible).toBe(true);
    expect(badTimestampTrial.sharedTeamAccess).toBe(false);
  });

  it("fails closed on paid features for past_due and canceled while preserving desk access", () => {
    for (const status of ["past_due", "canceled"] as const) {
      const ent = resolveCloudEntitlements({
        plan: "enterprise",
        status,
        seatLimit: 25,
      });
      expect(ent).toEqual({
        plan: "enterprise",
        effectivePlan: "starter",
        status,
        deskAccessible: true,
        trialExpired: false,
        seatLimit: 25,
        hostedSleep: false,
        pgvector: false,
        sharedTeamAccess: false,
        customAgreement: false,
      });
    }
  });

  it("fails closed completely for suspended subscriptions (deskAccessible=false)", () => {
    const ent = resolveCloudEntitlements({
      plan: "enterprise",
      status: "suspended",
      seatLimit: 10,
    });
    expect(ent).toEqual({
      plan: "enterprise",
      effectivePlan: "starter",
      status: "suspended",
      deskAccessible: false,
      trialExpired: false,
      seatLimit: 10,
      hostedSleep: false,
      pgvector: false,
      sharedTeamAccess: false,
      customAgreement: false,
    });
  });

  it("evaluates hasCloudEntitlement, assertCloudEntitlement, and requireEntitlement without leaking tenant_id", async () => {
    const starter = resolveCloudEntitlements({ plan: "starter", status: "active" });
    const premium = resolveCloudEntitlements({ plan: "premium", status: "active" });
    const team = resolveCloudEntitlements({ plan: "team", status: "active", seatLimit: 5 });
    const enterprise = resolveCloudEntitlements({ plan: "enterprise", status: "active" });
    const suspended = resolveCloudEntitlements({ plan: "enterprise", status: "suspended" });

    expect(hasCloudEntitlement(starter, "hostedSleep")).toBe(false);
    expect(hasCloudEntitlement(premium, "hostedSleep")).toBe(true);
    expect(hasCloudEntitlement(premium, "pgvector")).toBe(true);
    expect(hasCloudEntitlement(premium, "sharedTeamAccess")).toBe(false);
    expect(hasCloudEntitlement(team, "sharedTeamAccess")).toBe(true);
    expect(hasCloudEntitlement(team, "customAgreement")).toBe(false);
    expect(hasCloudEntitlement(enterprise, "customAgreement")).toBe(true);
    expect(hasCloudEntitlement(suspended, "hostedSleep")).toBe(false);

    // assertCloudEntitlement passes on entitled feature
    expect(() => assertCloudEntitlement(premium, "hostedSleep")).not.toThrow();
    expect(() => assertCloudEntitlement(team, "sharedTeamAccess")).not.toThrow();

    // assertCloudEntitlement throws PLAN_UPGRADE_REQUIRED with minimum required plan
    let caughtUpgrade: unknown;
    try {
      assertCloudEntitlement(starter, "hostedSleep");
    } catch (err) {
      caughtUpgrade = err;
    }
    expect(caughtUpgrade).toBeInstanceOf(CloudEntitlementError);
    expect(caughtUpgrade).toMatchObject({
      status: 402,
      code: "PLAN_UPGRADE_REQUIRED",
      feature: "hostedSleep",
      requiredPlan: "premium",
    });

    // assertCloudEntitlement throws ACCOUNT_SUSPENDED when suspended
    let caughtSuspended: unknown;
    try {
      assertCloudEntitlement(suspended, "hostedSleep");
    } catch (err) {
      caughtSuspended = err;
    }
    expect(caughtSuspended).toBeInstanceOf(CloudEntitlementError);
    expect(caughtSuspended).toMatchObject({
      status: 402,
      code: "ACCOUNT_SUSPENDED",
      feature: "hostedSleep",
    });

    // requireEntitlement returns null when allowed, 402 JSON response when denied
    expect(requireEntitlement(team, "sharedTeamAccess")).toBeNull();

    const deniedRes = requireEntitlement(premium, "sharedTeamAccess");
    expect(deniedRes).not.toBeNull();
    expect(deniedRes?.status).toBe(402);
    const deniedText = await deniedRes?.text();
    expect(deniedText).not.toContain("tenant_id");
    expect(JSON.parse(deniedText ?? "{}")).toMatchObject({
      error: {
        code: "PLAN_UPGRADE_REQUIRED",
      },
    });

    const suspendedRes = requireEntitlement(suspended, "pgvector");
    expect(suspendedRes?.status).toBe(402);
    expect(await suspendedRes?.json()).toMatchObject({
      error: {
        code: "ACCOUNT_SUSPENDED",
      },
    });
  });

  it("enforces seat limits for single-user, team, enterprise, downgraded, and suspended subscriptions", () => {
    const starter = resolveCloudEntitlements({ plan: "starter", status: "active" });
    expect(checkSeatLimit(starter, 0)).toEqual({
      allowed: true,
      seatLimit: 1,
      activeMemberCount: 0,
    });
    expect(checkSeatLimit(starter, 1)).toEqual({
      allowed: true,
      seatLimit: 1,
      activeMemberCount: 1,
    });
    expect(checkSeatLimit(starter, 2)).toEqual({
      allowed: false,
      seatLimit: 1,
      activeMemberCount: 2,
    });

    const teamCapped = resolveCloudEntitlements({ plan: "team", status: "active", seatLimit: 3 });
    expect(checkSeatLimit(teamCapped, 3)).toEqual({
      allowed: true,
      seatLimit: 3,
      activeMemberCount: 3,
    });
    expect(checkSeatLimit(teamCapped, 4)).toEqual({
      allowed: false,
      seatLimit: 3,
      activeMemberCount: 4,
    });

    const enterpriseUnlimited = resolveCloudEntitlements({
      plan: "enterprise",
      status: "active",
      seatLimit: null,
    });
    expect(checkSeatLimit(enterpriseUnlimited, 500)).toEqual({
      allowed: true,
      seatLimit: null,
      activeMemberCount: 500,
    });

    // Canceled team plan falls back to single-user seat limit
    const canceledTeam = resolveCloudEntitlements({
      plan: "team",
      status: "canceled",
      seatLimit: 10,
    });
    expect(checkSeatLimit(canceledTeam, 1)).toEqual({
      allowed: true,
      seatLimit: 1,
      activeMemberCount: 1,
    });
    expect(checkSeatLimit(canceledTeam, 2)).toEqual({
      allowed: false,
      seatLimit: 1,
      activeMemberCount: 2,
    });

    // Suspended plan denies all seats
    const suspended = resolveCloudEntitlements({
      plan: "team",
      status: "suspended",
      seatLimit: 10,
    });
    expect(checkSeatLimit(suspended, 1)).toEqual({
      allowed: false,
      seatLimit: 10,
      activeMemberCount: 1,
    });

    // Rejects invalid seatLimit / activeMemberCount inputs
    expect(() =>
      resolveCloudEntitlements({ plan: "team", status: "active", seatLimit: 0 }),
    ).toThrow(RangeError);
    expect(() => checkSeatLimit(teamCapped, -1)).toThrow(RangeError);
  });
});
