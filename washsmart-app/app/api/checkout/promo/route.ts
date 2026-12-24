/* POST /api/checkout/promo — redeem a 100%-off promo code.
 *
 * Body: { planId, promoCode }. The code is re-validated server-side
 * (validate_promo_code runs as the buyer, so per-user caps apply) and
 * must cover the FULL plan price; the mint then runs through the
 * service-role-only topup_subscription_for RPC (migration_035) so the
 * browser can never grant itself a free plan with an arbitrary code —
 * or with none. Partial discounts go through Paystack + /api/paystack/
 * verify as usual.
 */

import { userClient } from "@/lib/api-auth";
import { adminClient } from "@/lib/supabase-admin";
import { buyerPricing, enforcePaidCategory } from "@/lib/category-server";
import {
  claimPromoRedemption,
  linkPromoClaimPayment,
  releasePromoClaim,
} from "@/lib/promo-claim";
import { promoDiscountFor } from "@/lib/category-pricing";

export async function POST(request: Request) {
  let body: { planId?: string; promoCode?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid request." }, { status: 400 });
  }
  const planId = body.planId?.trim();
  const promoCode = body.promoCode?.trim().toUpperCase() || null;
  if (!planId || !promoCode) {
    return Response.json(
      { ok: false, error: "Missing plan or promo code." },
      { status: 400 }
    );
  }

  const auth = await userClient(request);
  if (!auth) {
    return Response.json(
      { ok: false, error: "You need to be signed in." },
      { status: 401 }
    );
  }
  const { sb, userId } = auth;

  const admin = adminClient();
  if (!admin) {
    console.error("checkout/promo: SUPABASE_SERVICE_ROLE_KEY not configured");
    return Response.json(
      { ok: false, error: "Promo redemption is unavailable right now." },
      { status: 500 }
    );
  }

  const { data: plan } = await sb
    .from("plans")
    .select("id,name,amount,washes,car_limit")
    .eq("id", planId)
    .maybeSingle();
  if (!plan) {
    return Response.json({ ok: false, error: "Unknown plan." }, { status: 400 });
  }

  const { data: v } = await sb.rpc("validate_promo_code", {
    p_code: promoCode,
    p_plan_id: planId,
  });
  const promo = (v as any[])?.[0] ?? null;
  if (!promo) {
    return Response.json(
      { ok: false, error: "That code isn't valid for this plan." },
      { status: 400 }
    );
  }
  // Category pricing (migration_055): the code must cover the full
  // CATEGORY price for this buyer, and a rollover top-up is never
  // covered by a promo — that renewal goes through Paystack, where
  // only the top-up is charged.
  const pricing = await buyerPricing(admin, userId, {
    amount: Number(plan.amount),
    washes: Number(plan.washes),
    carLimit: Number((plan as any).car_limit) || null,
  });
  const discount = promoDiscountFor(
    promo.kind,
    Number(promo.value),
    pricing.price
  );
  if (discount < pricing.price) {
    return Response.json(
      { ok: false, error: "That code doesn't cover the full price." },
      { status: 402 }
    );
  }
  if (pricing.rolloverTopup > 0) {
    return Response.json(
      {
        ok: false,
        error:
          "Your rolled-over washes need a category top-up — pay it on the checkout screen and the code still applies.",
        code: "TOPUP_DUE",
      },
      { status: 402 }
    );
  }

  // Atomic claim BEFORE minting (2026-12-24): exactly one concurrent
  // request wins the redemption; losers never mint. Released below
  // if the mint itself fails, so a retry stays possible.
  const claim = await claimPromoRedemption(admin, promo.promo_id, userId);
  if (!claim.ok) {
    const error =
      claim.reason === "already_used"
        ? "You've already used that code."
        : claim.reason === "exhausted"
          ? "That code is fully redeemed."
          : "That code isn't valid for this plan.";
    return Response.json({ ok: false, error }, { status: 400 });
  }

  const reference = `PROMO-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)
    .toUpperCase()}`;
  const bonusWashes =
    promo.kind === "bonus_washes" ? Math.round(Number(promo.value)) : 0;

  const mintArgs: Record<string, unknown> = {
    p_user_id: userId,
    p_plan_id: planId,
    p_method: "promo",
    p_reference: reference,
    p_bonus_washes: bonusWashes,
  };
  if (pricing.active) {
    mintArgs.p_category = pricing.category;
    mintArgs.p_topup_amount = 0;
  }
  const mint = await admin.rpc("topup_subscription_for", mintArgs);
  if (mint.error || !mint.data) {
    await releasePromoClaim(admin, promo.promo_id, userId);
    return Response.json(
      { ok: false, error: "Could not redeem that code. Please try again." },
      { status: 500 }
    );
  }
  const subId = mint.data as string;

  if (pricing.active) {
    await enforcePaidCategory(admin, {
      userId,
      subscriptionId: subId,
      paidCategory: pricing.category,
      planWashes: Number(plan.washes),
      reference,
    });
  }
  await linkPromoClaimPayment(admin, promo.promo_id, userId, reference);

  return Response.json({ ok: true, subscriptionId: subId });
}
