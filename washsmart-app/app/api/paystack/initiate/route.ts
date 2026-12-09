/* POST /api/paystack/initiate — open a payment intent (bug B1/B2 fix).
 *
 * Body: { planId, promoCode? }. Runs BEFORE the Paystack popup:
 * validates the promo server-side (as the buyer, so per-user caps
 * apply), locks the expected amount, generates an unguessable
 * reference with crypto.randomUUID() (P-M1 — the old client-side
 * timestamp + Math.random references are gone), and persists
 * everything in payment_intents. The popup then charges exactly the
 * returned amount under the returned reference, and activation
 * (verify route or webhook) checks against this locked record.
 */

import { randomUUID } from "crypto";
import { userClient } from "@/lib/api-auth";
import { adminClient } from "@/lib/supabase-admin";

export async function POST(request: Request) {
  if (!process.env.PAYSTACK_SECRET_KEY) {
    return Response.json(
      { ok: false, error: "Payments are not configured yet." },
      { status: 500 }
    );
  }
  let body: { planId?: string; promoCode?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid request." }, { status: 400 });
  }
  const planId = body.planId?.trim();
  const promoCode = body.promoCode?.trim().toUpperCase() || null;
  if (!planId) {
    return Response.json({ ok: false, error: "Missing plan." }, { status: 400 });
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

  const { data: plan } = await sb
    .from("plans")
    .select("id,name,amount,washes")
    .eq("id", planId)
    .maybeSingle();
  if (!plan) {
    return Response.json({ ok: false, error: "Unknown plan." }, { status: 400 });
  }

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

  const discountNaira = promo ? Number(promo.discount_naira ?? 0) : 0;
  const expectedKobo = Math.round((Number(plan.amount) - discountNaira) * 100);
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

  const reference = `WS-${randomUUID().replace(/-/g, "").slice(0, 26).toUpperCase()}`;
  const { error } = await admin.from("payment_intents").insert({
    reference,
    user_id: userId,
    plan_id: planId,
    promo_code: promoCode,
    promo_id: promo?.promo_id ?? null,
    promo_kind: promo?.kind ?? null,
    bonus_washes: bonusWashes,
    expected_kobo: expectedKobo,
    status: "initiated",
  });
  if (error) {
    console.error("paystack initiate: intent insert failed", error);
    return Response.json(
      { ok: false, error: "Could not start the payment. Please try again." },
      { status: 500 }
    );
  }

  return Response.json({ ok: true, reference, amountKobo: expectedKobo });
}
