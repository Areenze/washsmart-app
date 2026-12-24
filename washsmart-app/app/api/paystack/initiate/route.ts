/* POST /api/paystack/initiate — open a payment intent (bug B1/B2 fix).
 *
 * Body: { planId, promoCode? } for a plan purchase/renewal, or
 * { purpose: "category_topup", vehicleId } for a mid-cycle category
 * top-up (migration_055). Runs BEFORE the Paystack popup: validates
 * the promo server-side (as the buyer, so per-user caps apply),
 * locks the expected amount, generates an unguessable reference
 * with crypto.randomUUID() (P-M1 — the old client-side timestamp +
 * Math.random references are gone), and persists everything in
 * payment_intents. The popup then charges exactly the returned
 * amount under the returned reference, and activation (verify route
 * or webhook) checks against this locked record.
 *
 * Category pricing: the amount is computed server-side from the
 * buyer's largest registered category (lib/category-server.ts) —
 * never from a client-sent amount or category. A renewal that rolls
 * credits into a larger category adds the rollover top-up. Before
 * migration_055 the amount is exactly the legacy saloon anchor.
 */

import { randomUUID } from "crypto";
import { userClient } from "@/lib/api-auth";
import { adminClient } from "@/lib/supabase-admin";
import { buyerPricing, vehicleTopupQuote } from "@/lib/category-server";
import { promoDiscountFor } from "@/lib/category-pricing";

function newReference(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, "").slice(0, 26).toUpperCase()}`;
}

export async function POST(request: Request) {
  if (!process.env.PAYSTACK_SECRET_KEY) {
    return Response.json(
      { ok: false, error: "Payments are not configured yet." },
      { status: 500 }
    );
  }
  let body: {
    planId?: string;
    promoCode?: string;
    purpose?: string;
    vehicleId?: string;
  };
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid request." }, { status: 400 });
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
    console.error("paystack initiate: SUPABASE_SERVICE_ROLE_KEY not configured");
    return Response.json(
      { ok: false, error: "Payments are not configured yet." },
      { status: 500 }
    );
  }

  /* ---- mid-cycle category top-up (migration_055) ---- */
  if (body.purpose === "category_topup") {
    const vehicleId = body.vehicleId?.trim();
    if (!vehicleId) {
      return Response.json({ ok: false, error: "Missing vehicle." }, { status: 400 });
    }
    const quote = await vehicleTopupQuote(admin, userId, vehicleId);
    if (!quote.ok) {
      return Response.json({ ok: false, error: quote.error }, { status: quote.status });
    }
    const reference = newReference("WS-TOP");
    if (quote.amount <= 0) {
      // No credits remaining to reprice — activation is free. The
      // RPC re-validates everything server-side before clearing the
      // pending flag.
      const { data: subId, error } = await admin.rpc("apply_category_topup", {
        p_user_id: userId,
        p_vehicle_id: vehicleId,
        p_category: quote.category,
        p_amount: 0,
        p_reference: reference,
      });
      if (error) {
        console.error("paystack initiate: free top-up failed", error);
        return Response.json(
          { ok: false, error: "Could not activate this car. Please try again." },
          { status: 500 }
        );
      }
      return Response.json({
        ok: true,
        free: true,
        activated: true,
        subscriptionId: subId,
        amountKobo: 0,
      });
    }
    const expectedKobo = Math.round(quote.amount * 100);
    const { error } = await admin.from("payment_intents").insert({
      reference,
      user_id: userId,
      plan_id: quote.planId,
      purpose: "category_topup",
      category: quote.category,
      vehicle_id: vehicleId,
      topup_amount: quote.amount,
      expected_kobo: expectedKobo,
      status: "initiated",
    });
    if (error) {
      console.error("paystack initiate: top-up intent insert failed", error);
      return Response.json(
        { ok: false, error: "Could not start the payment. Please try again." },
        { status: 500 }
      );
    }
    return Response.json({ ok: true, reference, amountKobo: expectedKobo });
  }

  /* ---- plan purchase / renewal ---- */
  const planId = body.planId?.trim();
  const promoCode = body.promoCode?.trim().toUpperCase() || null;
  if (!planId) {
    return Response.json({ ok: false, error: "Missing plan." }, { status: 400 });
  }

  const { data: plan } = await sb
    .from("plans")
    .select("id,name,amount,washes,car_limit")
    .eq("id", planId)
    .maybeSingle();
  if (!plan) {
    return Response.json({ ok: false, error: "Unknown plan." }, { status: 400 });
  }

  // Server-side price authority: category price + rollover top-up.
  const pricing = await buyerPricing(admin, userId, {
    amount: Number(plan.amount),
    washes: Number(plan.washes),
    carLimit: Number((plan as any).car_limit) || null,
  });

  let promo: {
    promo_id: string;
    kind: string;
    value: number;
    discount_naira: number;
  } | null = null;
  if (promoCode) {
    const { data: v } = await sb.rpc("validate_promo_code", {
      p_code: promoCode,
      p_plan_id: planId,
    });
    promo = (v as any[])?.[0] ?? null;
    if (!promo) {
      return Response.json(
        { ok: false, error: "That code isn't valid for this plan." },
        { status: 400 }
      );
    }
  }

  // Discount applies to the category plan price (the RPC computes
  // it against the saloon anchor; recompute against the real price).
  // The rollover top-up is never discounted.
  const discountNaira = promo
    ? promoDiscountFor(promo.kind, Number(promo.value), pricing.price)
    : 0;
  const expectedKobo = Math.round(
    (pricing.price + pricing.rolloverTopup - discountNaira) * 100
  );
  if (expectedKobo <= 0) {
    // Fully covered by the promo — no Paystack charge; the client
    // redeems through /api/checkout/promo instead.
    return Response.json(
      { ok: false, error: "This code covers the full price — use Redeem instead.", code: "FREE" },
      { status: 400 }
    );
  }
  const bonusWashes =
    promo?.kind === "bonus_washes" ? Math.round(Number(promo.value)) : 0;

  const reference = newReference("WS");
  const intent: Record<string, unknown> = {
    reference,
    user_id: userId,
    plan_id: planId,
    promo_code: promoCode,
    promo_id: promo?.promo_id ?? null,
    promo_kind: promo?.kind ?? null,
    bonus_washes: bonusWashes,
    expected_kobo: expectedKobo,
    status: "initiated",
  };
  // Category columns exist only after migration_055; when pricing
  // is inactive the intent insert must stay byte-identical to the
  // legacy shape.
  if (pricing.active) {
    intent.purpose = "plan";
    intent.category = pricing.category;
    intent.topup_amount = pricing.rolloverTopup;
  }
  const { error } = await admin.from("payment_intents").insert(intent);
  if (error) {
    console.error("paystack initiate: intent insert failed", error);
    return Response.json(
      { ok: false, error: "Could not start the payment. Please try again." },
      { status: 500 }
    );
  }

  return Response.json({ ok: true, reference, amountKobo: expectedKobo });
}
