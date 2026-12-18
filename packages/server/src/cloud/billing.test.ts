import { describe, expect, it, vi } from "vitest";
import {
  BillingWebhookError,
  createStripeBillingProvider,
  signStripeWebhookPayload,
  verifyStripeWebhookSignature,
} from "./billing.js";

const TEST_WEBHOOK_SECRET = "whsec_test_loredesk_cloud_billing_secret";

describe("Stripe-compatible billing provider", () => {
  it("verifies valid HMAC-SHA256 signatures and rejects invalid, missing, malformed, and out-of-tolerance timestamps", () => {
    const rawBody = JSON.stringify({ id: "evt_sig_1", type: "invoice.paid", data: { object: {} } });
    const nowSec = 1_780_000_000;
    const nowMs = nowSec * 1000;

    const validHeader = signStripeWebhookPayload({
      rawBody,
      webhookSecret: TEST_WEBHOOK_SECRET,
      timestampSeconds: nowSec,
    });
    expect(
      verifyStripeWebhookSignature({
        rawBody,
        signatureHeader: validHeader,
        webhookSecret: TEST_WEBHOOK_SECRET,
        nowMs,
      }),
    ).toEqual({ timestampSeconds: nowSec });

    // Supports multiple v1 signatures (secret rotation window)
    const multiSigHeader = `t=${nowSec},v1=${"0".repeat(64)},${validHeader.split(",")[1]}`;
    expect(
      verifyStripeWebhookSignature({
        rawBody,
        signatureHeader: multiSigHeader,
        webhookSecret: TEST_WEBHOOK_SECRET,
        nowMs,
      }),
    ).toEqual({ timestampSeconds: nowSec });

    // Missing header -> 401 INVALID_SIGNATURE
    expect(() =>
      verifyStripeWebhookSignature({
        rawBody,
        signatureHeader: null,
        webhookSecret: TEST_WEBHOOK_SECRET,
        nowMs,
      }),
    ).toThrowError(BillingWebhookError);

    // Tampered body -> 401 INVALID_SIGNATURE
    try {
      verifyStripeWebhookSignature({
        rawBody: `${rawBody} `,
        signatureHeader: validHeader,
        webhookSecret: TEST_WEBHOOK_SECRET,
        nowMs,
      });
      expect.unreachable("should reject tampered body");
    } catch (err) {
      expect(err).toBeInstanceOf(BillingWebhookError);
      expect(err).toMatchObject({ status: 401, code: "INVALID_SIGNATURE" });
    }

    // Wrong secret -> 401 INVALID_SIGNATURE
    const wrongSecretHeader = signStripeWebhookPayload({
      rawBody,
      webhookSecret: "whsec_wrong_secret",
      timestampSeconds: nowSec,
    });
    expect(() =>
      verifyStripeWebhookSignature({
        rawBody,
        signatureHeader: wrongSecretHeader,
        webhookSecret: TEST_WEBHOOK_SECRET,
        nowMs,
      }),
    ).toThrowError(BillingWebhookError);

    // Stale timestamp (> 300s old) -> 401 TIMESTAMP_OUT_OF_TOLERANCE
    const staleHeader = signStripeWebhookPayload({
      rawBody,
      webhookSecret: TEST_WEBHOOK_SECRET,
      timestampSeconds: nowSec - 301,
    });
    try {
      verifyStripeWebhookSignature({
        rawBody,
        signatureHeader: staleHeader,
        webhookSecret: TEST_WEBHOOK_SECRET,
        nowMs,
      });
      expect.unreachable("should reject stale timestamp");
    } catch (err) {
      expect(err).toBeInstanceOf(BillingWebhookError);
      expect(err).toMatchObject({ status: 401, code: "TIMESTAMP_OUT_OF_TOLERANCE" });
    }

    // Future timestamp (> 300s ahead) -> 401 TIMESTAMP_OUT_OF_TOLERANCE
    const futureHeader = signStripeWebhookPayload({
      rawBody,
      webhookSecret: TEST_WEBHOOK_SECRET,
      timestampSeconds: nowSec + 301,
    });
    try {
      verifyStripeWebhookSignature({
        rawBody,
        signatureHeader: futureHeader,
        webhookSecret: TEST_WEBHOOK_SECRET,
        nowMs,
      });
      expect.unreachable("should reject future timestamp");
    } catch (err) {
      expect(err).toBeInstanceOf(BillingWebhookError);
      expect(err).toMatchObject({ status: 401, code: "TIMESTAMP_OUT_OF_TOLERANCE" });
    }

    // Malformed header -> 401 INVALID_SIGNATURE
    expect(() =>
      verifyStripeWebhookSignature({
        rawBody,
        signatureHeader: "not-a-valid-header",
        webhookSecret: TEST_WEBHOOK_SECRET,
        nowMs,
      }),
    ).toThrowError(BillingWebhookError);
  });

  it("normalizes Stripe webhook events using ONLY runtime-injected priceIds and metadata fallback", () => {
    const nowSec = 1_780_000_000;
    const nowMs = nowSec * 1000;

    const provider = createStripeBillingProvider({
      webhookSecret: TEST_WEBHOOK_SECRET,
      priceIds: {
        starter: "price_runtime_starter",
        premium: "price_runtime_premium",
        team: "price_runtime_team",
        enterprise: "price_runtime_enterprise",
      },
    });

    function parseSigned(payload: unknown) {
      const rawBody = JSON.stringify(payload);
      const signatureHeader = signStripeWebhookPayload({
        rawBody,
        webhookSecret: TEST_WEBHOOK_SECRET,
        timestampSeconds: nowSec,
      });
      return provider.verifyAndParseWebhook({ rawBody, signatureHeader, nowMs });
    }

    // 1. checkout.session.completed
    expect(
      parseSigned({
        id: "evt_checkout_1",
        type: "checkout.session.completed",
        data: {
          object: {
            client_reference_id: "acct_123",
            customer: "cus_123",
            subscription: "sub_123",
            payment_status: "paid",
            metadata: { price_id: "price_runtime_premium" },
          },
        },
      }),
    ).toEqual({
      provider: "stripe",
      eventId: "evt_checkout_1",
      eventType: "checkout.session.completed",
      accountId: "acct_123",
      providerCustomerId: "cus_123",
      providerSubscriptionId: "sub_123",
      plan: "premium",
      status: "active",
    });

    // 2. customer.subscription.created (trialing team plan with seat quantity)
    expect(
      parseSigned({
        id: "evt_sub_created_1",
        type: "customer.subscription.created",
        data: {
          object: {
            id: "sub_team_1",
            customer: "cus_team_1",
            status: "trialing",
            trial_end: 1_781_000_000,
            current_period_end: 1_782_000_000,
            cancel_at_period_end: false,
            metadata: { account_id: "acct_team_1" },
            items: {
              data: [{ price: { id: "price_runtime_team" }, quantity: 8 }],
            },
          },
        },
      }),
    ).toEqual({
      provider: "stripe",
      eventId: "evt_sub_created_1",
      eventType: "customer.subscription.created",
      accountId: "acct_team_1",
      providerCustomerId: "cus_team_1",
      providerSubscriptionId: "sub_team_1",
      plan: "team",
      status: "trialing",
      seatLimit: 8,
      trialEndsAt: new Date(1_781_000_000 * 1000).toISOString(),
      currentPeriodEnd: new Date(1_782_000_000 * 1000).toISOString(),
      cancelAtPeriodEnd: false,
    });

    // 3. customer.subscription.updated (unpaid -> suspended, metadata.plan fallback when price unknown)
    expect(
      parseSigned({
        id: "evt_sub_updated_1",
        type: "customer.subscription.updated",
        data: {
          object: {
            id: "sub_ent_1",
            customer: "cus_ent_1",
            status: "unpaid",
            trial_end: null,
            cancel_at_period_end: true,
            metadata: { account_id: "acct_ent_1", plan: "enterprise", seat_limit: "50" },
            items: { data: [{ price: { id: "price_unmapped" }, quantity: 1 }] },
          },
        },
      }),
    ).toEqual({
      provider: "stripe",
      eventId: "evt_sub_updated_1",
      eventType: "customer.subscription.updated",
      accountId: "acct_ent_1",
      providerCustomerId: "cus_ent_1",
      providerSubscriptionId: "sub_ent_1",
      plan: "enterprise",
      status: "suspended",
      seatLimit: 50,
      trialEndsAt: null,
      cancelAtPeriodEnd: true,
    });

    // 4. customer.subscription.deleted -> canceled
    expect(
      parseSigned({
        id: "evt_sub_deleted_1",
        type: "customer.subscription.deleted",
        data: {
          object: {
            id: "sub_123",
            customer: "cus_123",
            items: { data: [{ price: { id: "price_runtime_premium" } }] },
          },
        },
      }),
    ).toEqual({
      provider: "stripe",
      eventId: "evt_sub_deleted_1",
      eventType: "customer.subscription.deleted",
      providerCustomerId: "cus_123",
      providerSubscriptionId: "sub_123",
      plan: "premium",
      status: "canceled",
      cancelAtPeriodEnd: false,
      trialEndsAt: null,
    });

    // 5. invoice.payment_failed -> past_due
    expect(
      parseSigned({
        id: "evt_inv_fail_1",
        type: "invoice.payment_failed",
        data: {
          object: {
            customer: "cus_123",
            subscription: "sub_123",
          },
        },
      }),
    ).toEqual({
      provider: "stripe",
      eventId: "evt_inv_fail_1",
      eventType: "invoice.payment_failed",
      providerCustomerId: "cus_123",
      providerSubscriptionId: "sub_123",
      status: "past_due",
    });

    // 6. invoice.paid / invoice.payment_succeeded -> active
    expect(
      parseSigned({
        id: "evt_inv_paid_1",
        type: "invoice.paid",
        data: {
          object: {
            customer: "cus_123",
            subscription: "sub_123",
            lines: {
              data: [
                {
                  price: { id: "price_runtime_enterprise" },
                  period: { end: 1_785_000_000 },
                },
              ],
            },
          },
        },
      }),
    ).toEqual({
      provider: "stripe",
      eventId: "evt_inv_paid_1",
      eventType: "invoice.paid",
      providerCustomerId: "cus_123",
      providerSubscriptionId: "sub_123",
      plan: "enterprise",
      status: "active",
      currentPeriodEnd: new Date(1_785_000_000 * 1000).toISOString(),
    });
  });

  it("supports optional Checkout and Billing Portal session creation with runtime-injected Price IDs", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const target = String(url);
      if (target.endsWith("/v1/checkout/sessions")) {
        return Response.json({ id: "cs_test_1", url: "https://checkout.stripe.test/cs_test_1" });
      }
      return Response.json({ id: "bps_test_1", url: "https://billing.stripe.test/bps_test_1" });
    });

    const provider = createStripeBillingProvider({
      webhookSecret: TEST_WEBHOOK_SECRET,
      apiKey: "sk_test_runtime_key",
      priceIds: { premium: "price_injected_premium" },
      fetchImpl: fetchMock,
    });

    const checkout = await provider.createCheckoutSession?.({
      accountId: "acct_1",
      email: "user@example.com",
      plan: "premium",
      successUrl: "https://cloud.example.com/billing/success",
      cancelUrl: "https://cloud.example.com/billing/cancel",
    });
    expect(checkout).toEqual({
      sessionId: "cs_test_1",
      url: "https://checkout.stripe.test/cs_test_1",
      provider: "stripe",
    });

    // Plan without configured runtime priceId fails closed
    await expect(
      provider.createCheckoutSession?.({
        accountId: "acct_1",
        email: "user@example.com",
        plan: "team",
        successUrl: "https://cloud.example.com/billing/success",
        cancelUrl: "https://cloud.example.com/billing/cancel",
      }),
    ).rejects.toThrow(BillingWebhookError);

    const portal = await provider.createPortalSession?.({
      providerCustomerId: "cus_1",
      returnUrl: "https://cloud.example.com/billing",
    });
    expect(portal).toEqual({
      sessionId: "bps_test_1",
      url: "https://billing.stripe.test/bps_test_1",
      provider: "stripe",
    });
  });
});
