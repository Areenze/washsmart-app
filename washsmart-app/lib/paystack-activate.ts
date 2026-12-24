/* Shared Paystack activation — used by POST /api/paystack/verify (the
 * signed-in buyer, in-tab) AND POST /api/paystack/webhook (Paystack's
 * charge.success callback, no browser involved).
 *
 * Bug-sweep fixes B1 / B2 / P-M1 (2026-12-09):
 *  - B1: the payment reference, buyer, plan, promo and expected amount
 *    are persisted in payment_intents BEFORE the popup opens
 *    (/api/paystack/initiate). If the tab dies after the charge, the
 *    webhook — or the buyer re-opening checkout — finishes activation
 *    from the intent alone. Nothing depends on the browser surviving.
 *  - B2: the amount is checked against the intent's locked
 *    expected_kobo, never against a promo re-validated after payment.
 *    (Legacy references with no intent fall back to accepting the full
 *    price or a currently-valid discount — a successful charge is
 *    never dead-ended.)
 *  - P-M1: the transaction is bound to the buyer — Paystack's customer
 *    email must match the intent owner's profile email, the metadata
 *    plan must match, and a signed-in caller can only activate their
 *    own intent.
 *
 * Idempotent per reference: the payments.reference UNIQUE row is the
 * claim ticket; re-running returns the existing subscription.
 */

import { adminClient } from "@/lib/supabase-admin";
import { maybeSendSubscriberWelcome } from "@/lib/welcome";
import { buyerPricing, enforcePaidCategory } from "@/lib/category-server";
import {
  claimPromoRedemption,
  linkPromoClaimPayment,
  releasePromoClaim,
} from "@/lib/promo-claim";
import { categoryPricingActive, promoDiscountFor } from "@/lib/category-pricing";
import {
  isVehicleClass,
  VEHICLE_CLASS_RANK,
  type VehicleClass,
} from "@/lib/vehicle-class";
import { recordPaymentFlag } from "@/lib/payment-flags";

export interface ActivateResult {
  ok: boolean;
  status: number;
  error?: string;
  subscriptionId?: string;
  duplicate?: boolean;
}

interface Intent {
  reference: string;
  user_id: string;
  plan_id: string;
  promo_code: string | null;
  promo_id: string | null;
  promo_kind: string | null;
  bonus_washes: number;
  expected_kobo: number;
  status: string;
  subscription_id: string | null;
  /* Category pricing (migration_055); null on pre-055 intents. */
  created_at?: string | null;
  purpose?: string | null;
  category?: string | null;
  vehicle_id?: string | null;
  topup_amount?: number | null;
}

export async function activatePaystackPayment(opts: {
  reference: string;
  /** Signed-in caller (verify route). Absent for the webhook. */
  callerUserId?: string;
  /** User-scoped client for the legacy promo re-validation fallback. */
  userSb?: any;
  planId?: string;
  promoCode?: string | null;
}): Promise<ActivateResult> {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) return { ok: false, status: 500, error: "Payments are not configured yet." };
  const admin = adminClient();
  if (!admin) {
    console.error("paystack activate: SUPABASE_SERVICE_ROLE_KEY not configured");
    return { ok: false, status: 500, error: "Payments are not configured yet." };
  }
  const reference = opts.reference.trim();

  // ---- the intent (B1) ----
  const { data: intentRow } = await admin
    .from("payment_intents")
    .select("*")
    .eq("reference", reference)
    .maybeSingle();
  const intent = (intentRow as Intent | null) ?? null;

  if (intent && opts.callerUserId && intent.user_id !== opts.callerUserId) {
    return {
      ok: false,
      status: 403,
      error: "This payment belongs to a different account.",
    };
  }
  if (intent?.subscription_id) {
    return { ok: true, status: 200, subscriptionId: intent.subscription_id, duplicate: true };
  }

  // ---- idempotency: a payments row already claims this reference ----
  const { data: existing } = await admin
    .from("payments")
    .select("subscription_id,owner_id")
    .eq("reference", reference)
    .maybeSingle();
  if (existing?.subscription_id) {
    if (opts.callerUserId && (existing as any).owner_id !== opts.callerUserId) {
      return {
        ok: false,
        status: 403,
        error: "This payment belongs to a different account.",
      };
    }
    if (intent) {
      await admin
        .from("payment_intents")
        .update({ status: "activated", subscription_id: existing.subscription_id, updated_at: new Date().toISOString() })
        .eq("reference", reference);
    }
    return { ok: true, status: 200, subscriptionId: existing.subscription_id, duplicate: true };
  }

  // ---- verify with Paystack ----
  let verification: {
    status?: boolean;
    data?: {
      status?: string;
      amount?: number;
      currency?: string;
      customer?: { email?: string };
      metadata?: { plan_id?: string } | string;
    };
  };
  try {
    const res = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      { headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(8000) }
    );
    verification = await res.json();
  } catch {
    return { ok: false, status: 502, error: "Could not reach Paystack. Please try again." };
  }
  const tx = verification?.data;
  if (!verification?.status || tx?.status !== "success") {
    return { ok: false, status: 402, error: "Payment was not successful." };
  }
  const metaPlan =
    tx.metadata && typeof tx.metadata === "object" ? tx.metadata.plan_id : undefined;

  // ---- resolve buyer / plan / expected amount ----
  let userId: string | null = null;
  let planId: string | null = null;
  let bonusWashes = 0;
  let promoId: string | null = null;
  // Each acceptable paid amount carries the category/top-up it pays
  // for, so the mint records exactly what was bought.
  let expectedOptions: {
    kobo: number;
    category: VehicleClass | null;
    topupAmount: number;
  }[] = [];

  if (intent) {
    userId = intent.user_id;
    planId = intent.plan_id;
    bonusWashes = intent.bonus_washes ?? 0;
    promoId = intent.promo_id;
    expectedOptions = [
      {
        kobo: intent.expected_kobo,
        // Pre-055 intents paid the saloon anchor: priced saloon,
        // larger cars stay pending until top-up/renewal.
        category: isVehicleClass(intent.category)
          ? intent.category
          : "saloon",
        topupAmount: Number(intent.topup_amount ?? 0),
      },
    ];
    if (opts.planId && opts.planId !== intent.plan_id) {
      return { ok: false, status: 400, error: "Plan does not match the payment." };
    }
  } else {
    // Legacy reference (minted client-side before payment_intents):
    // recover what we can and never dead-end a successful charge (B2).
    planId = opts.planId ?? metaPlan ?? null;
    if (!planId) return { ok: false, status: 400, error: "Missing plan for this payment." };
    userId = opts.callerUserId ?? null;
    if (!userId && tx.customer?.email) {
      const { data: prof } = await admin
        .from("profiles")
        .select("id")
        .ilike("email", tx.customer.email)
        .maybeSingle();
      userId = (prof as any)?.id ?? null;
    }
    if (!userId) {
      return { ok: false, status: 422, error: "No WashSMART account matches this payment." };
    }
    const { data: plan } = await admin
      .from("plans")
      .select("amount,washes,car_limit")
      .eq("id", planId)
      .maybeSingle();
    if (!plan) return { ok: false, status: 400, error: "Unknown plan." };
    // Legacy references may have paid the saloon anchor or (after
    // migration_055) the buyer's computed category price + rollover
    // top-up. Both are server-computed; nothing client-sent counts.
    const pricing = await buyerPricing(admin, userId, {
      amount: Number((plan as any).amount),
      washes: Number((plan as any).washes),
      carLimit: Number((plan as any).car_limit) || null,
    });
    expectedOptions = [
      {
        kobo: Math.round(Number((plan as any).amount) * 100),
        category: "saloon",
        topupAmount: 0,
      },
    ];
    if (pricing.active) {
      expectedOptions.push({
        kobo: Math.round((pricing.price + pricing.rolloverTopup) * 100),
        category: pricing.category,
        topupAmount: pricing.rolloverTopup,
      });
    }
    // A discount that is valid for this buyer right now is also an
    // acceptable amount (caller path only — needs the user session).
    if (opts.promoCode && opts.userSb) {
      const { data: v } = await opts.userSb.rpc("validate_promo_code", {
        p_code: opts.promoCode,
        p_plan_id: planId,
      });
      const promo = (v as any[])?.[0] ?? null;
      if (promo) {
        const disc = Number(promo.discount_naira ?? 0);
        if (disc > 0) {
          expectedOptions.push({
            kobo: Math.round((Number((plan as any).amount) - disc) * 100),
            category: "saloon",
            topupAmount: 0,
          });
        }
        if (pricing.active) {
          const catDisc = promoDiscountFor(
            promo.kind,
            Number(promo.value),
            pricing.price
          );
          if (catDisc > 0) {
            expectedOptions.push({
              kobo: Math.round(
                (pricing.price + pricing.rolloverTopup - catDisc) * 100
              ),
              category: pricing.category,
              topupAmount: pricing.rolloverTopup,
            });
          }
        }
        promoId = promo.promo_id;
        bonusWashes = promo.kind === "bonus_washes" ? Math.round(Number(promo.value)) : 0;
      }
    }
  }

  // Paid-but-not-activated must never strand silently (audit item
  // 10): every refusal below this point records a refund-due flag
  // visible in admin, with reason + reference (migration_062).
  const flagRefundDue = (reason: string, amount?: number) =>
    recordPaymentFlag(admin, {
      reference,
      kind: "refund_due",
      amount: amount ?? Math.round(Number(tx.amount ?? 0) / 100),
      reason,
    });

  // ---- buyer binding (P-M1) ----
  if (metaPlan && planId && metaPlan !== planId) {
    await flagRefundDue("Paid plan does not match payment metadata");
    return { ok: false, status: 402, error: "Payment was made for a different plan." };
  }
  const { data: owner } = await admin
    .from("profiles")
    .select("email")
    .eq("id", userId)
    .maybeSingle();
  const ownerEmail = String((owner as any)?.email ?? "").toLowerCase();
  const paidEmail = String(tx.customer?.email ?? "").toLowerCase();
  if (!ownerEmail || !paidEmail || ownerEmail !== paidEmail) {
    console.error("paystack activate: buyer email mismatch", { reference });
    await flagRefundDue("Payment email does not match account email");
    return {
      ok: false,
      status: 403,
      error: "The payment email does not match your account email.",
    };
  }

  // ---- amount guard (B2) ----
  const matched = expectedOptions.find((o) => o.kobo === Number(tx.amount));
  if (tx.currency !== "NGN" || !matched) {
    await flagRefundDue(
      `Paid amount/currency does not match plan (${tx.currency ?? "?"} ${tx.amount ?? "?"})`
    );
    return { ok: false, status: 402, error: "Paid amount does not match the plan." };
  }

  // ---- stale-discount guard (2026-12-24) ----
  // Intents used to honour a locked discount forever. Paid money is
  // never dead-ended for age alone, but a discount locked more than
  // 60 minutes ago is only honoured while the code itself is still
  // live; if it has since expired/been deactivated, activation is
  // refused and the payment flagged for refund via support (the
  // buyer paid less than the current price — minting would gift the
  // difference). Full-price and still-valid-code intents activate
  // regardless of age, so webhook retries never strand a payment.
  if (intent?.promo_id && intent.created_at) {
    const ageMs = Date.now() - new Date(intent.created_at).getTime();
    if (ageMs > 60 * 60 * 1000) {
      const { data: codeRow } = await admin
        .from("promo_codes")
        .select("active,starts_at,expires_at")
        .eq("id", intent.promo_id)
        .maybeSingle();
      const now = Date.now();
      const codeLive =
        !!codeRow &&
        codeRow.active &&
        (!codeRow.starts_at || new Date(codeRow.starts_at).getTime() <= now) &&
        (!codeRow.expires_at || new Date(codeRow.expires_at).getTime() > now);
      if (!codeLive) {
        console.error("paystack activate: stale discount refused", { reference });
        await flagRefundDue("Promo code expired since checkout started");
        await admin
          .from("payment_intents")
          .update({ status: "failed", updated_at: new Date().toISOString() })
          .eq("reference", reference);
        return {
          ok: false,
          status: 402,
          error:
            "That promo code has expired since checkout started. Contact support with your payment reference for a refund, then check out again.",
        };
      }
    }
  }

  // ---- category top-up purpose: activate the pending vehicle ----
  if (intent?.purpose === "category_topup") {
    const topup = await admin.rpc("apply_category_topup", {
      p_user_id: userId,
      p_vehicle_id: intent.vehicle_id,
      p_category: isVehicleClass(intent.category) ? intent.category : "saloon",
      p_amount: Number(intent.topup_amount ?? 0),
      p_reference: reference,
    });
    const topupSubId = (topup.data as string) ?? null;
    if (topup.error || !topupSubId) {
      const { data: raced } = await admin
        .from("payments")
        .select("subscription_id")
        .eq("reference", reference)
        .maybeSingle();
      if (raced?.subscription_id) {
        return { ok: true, status: 200, subscriptionId: raced.subscription_id, duplicate: true };
      }
      console.error("paystack activate: top-up apply failed", {
        code: (topup.error as { code?: string } | null)?.code ?? "no-sub",
        reference,
      });
      // Includes "top-up underpaid" on recompute: Paystack took the
      // money, activation refused — flag the full amount refund-due.
      await flagRefundDue(
        `Category top-up activation failed (${(topup.error as { message?: string } | null)?.message ?? "no subscription"})`
      );
      return {
        ok: false,
        status: 500,
        error: "Payment verified, but activation failed. Contact support with your payment reference.",
      };
    }
    await admin
      .from("payment_intents")
      .update({ status: "activated", subscription_id: topupSubId, updated_at: new Date().toISOString() })
      .eq("reference", reference);
    return { ok: true, status: 200, subscriptionId: topupSubId };
  }

  // ---- mint (service-role-only RPC) ----
  // After migration_055 the RPC takes the priced category + rollover
  // top-up actually paid for; before it, the legacy 5-arg call.
  const mintArgs: Record<string, unknown> = {
    p_user_id: userId,
    p_plan_id: planId,
    p_method: "paystack",
    p_reference: reference,
    p_bonus_washes: bonusWashes,
  };
  if (await categoryPricingActive(admin)) {
    mintArgs.p_category = matched.category ?? "saloon";
    mintArgs.p_topup_amount = matched.topupAmount;
  }
  // Atomic promo claim before minting (2026-12-24). Money is
  // already taken on this path, so a failed claim (code redeemed
  // concurrently / exhausted) never dead-ends the paid pack — it is
  // logged for follow-up instead. The free-promo route, where no
  // money moves, refuses outright on a failed claim.
  let promoClaimed = false;
  if (promoId) {
    const claim = await claimPromoRedemption(admin, promoId, userId);
    promoClaimed = claim.ok;
    if (!claim.ok) {
      console.error("paystack activate: promo claim failed on paid pack", {
        reference,
        reason: claim.reason,
      });
    }
  }
  const mint = await admin.rpc("topup_subscription_for", mintArgs);
  const subId = (mint.data as string) ?? null;
  if (mint.error || !subId) {
    // A concurrent webhook + verify can race: the loser hits the
    // payments.reference UNIQUE constraint. Treat that as success.
    const { data: raced } = await admin
      .from("payments")
      .select("subscription_id")
      .eq("reference", reference)
      .maybeSingle();
    if (raced?.subscription_id) {
      return { ok: true, status: 200, subscriptionId: raced.subscription_id, duplicate: true };
    }
    if (promoClaimed && promoId) {
      await releasePromoClaim(admin, promoId, userId);
    }
    const code = (mint.error as { code?: string } | null)?.code ?? "no-sub";
    console.error("paystack activate: mint failed", { code, reference });
    await flagRefundDue(`Pack mint failed (${code})`);
    return {
      ok: false,
      status: 500,
      error: "Payment verified, but activation failed. Contact support with your payment reference.",
    };
  }

  if (intent) {
    await admin
      .from("payment_intents")
      .update({ status: "activated", subscription_id: subId, updated_at: new Date().toISOString() })
      .eq("reference", reference);
  }

  // ---- paid-category enforcement + promo claim linkage ----
  if (matched.category) {
    const { data: planRow2 } = await admin
      .from("plans")
      .select("washes")
      .eq("id", planId)
      .maybeSingle();
    await enforcePaidCategory(admin, {
      userId,
      subscriptionId: subId,
      paidCategory: matched.category,
      planWashes: Number(planRow2?.washes ?? 0),
      reference,
    });
  }
  if (promoClaimed && promoId) {
    await linkPromoClaimPayment(admin, promoId, userId, reference);
  }

  // Rollover top-up shortfall: mint kept the partial top-up but the
  // pack stayed below the paid category — flag the top-up refund-due
  // so admin can refund or apply it manually (audit item 10).
  if (matched.topupAmount > 0 && matched.category) {
    const { data: minted } = await admin
      .from("subscriptions")
      .select("priced_category")
      .eq("id", subId)
      .maybeSingle();
    const actual = (minted as any)?.priced_category;
    if (
      isVehicleClass(actual) &&
      VEHICLE_CLASS_RANK[actual] < VEHICLE_CLASS_RANK[matched.category]
    ) {
      await flagRefundDue(
        `Rollover top-up shortfall: paid for ${matched.category}, pack priced ${actual}`,
        matched.topupAmount
      );
    }
  }

  // ---- notifications + welcome (best-effort) ----
  try {
    const { data: planRow } = await admin
      .from("plans")
      .select("name,washes")
      .eq("id", planId)
      .maybeSingle();
    const { data: subRow } = await admin
      .from("subscriptions")
      .select("washes_remaining")
      .eq("id", subId)
      .maybeSingle();
    const balance =
      typeof (subRow as any)?.washes_remaining === "number"
        ? `Your subscription is active — you now have ${(subRow as any).washes_remaining} washes.`
        : `Your subscription is active with ${(planRow as any)?.washes ?? ""} washes.`;
    await admin.from("notifications").insert({
      user_id: userId,
      kind: "payment_success",
      title: `Payment successful — ${(planRow as any)?.name ?? "WashSMART"}`,
      body: `₦${Number((tx.amount ?? 0) / 100).toLocaleString("en-NG")} received. ${balance}`,
      link: "/app",
      audience: "subscriber",
    });
  } catch {
    /* notifications are best-effort */
  }
  try {
    await maybeSendSubscriberWelcome(admin as any, {
      id: userId,
      email: ownerEmail || undefined,
    });
  } catch {
    /* welcome is best-effort */
  }

  return { ok: true, status: 200, subscriptionId: subId };
}
