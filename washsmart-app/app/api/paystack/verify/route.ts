/* POST /api/paystack/verify — server-side Paystack payment verification.
 *
 * The client collects the payment with Paystack Inline (public key only)
 * and posts the transaction reference here. Activation itself lives in
 * lib/paystack-activate.ts and is shared with the Paystack webhook:
 * the reference is looked up in payment_intents (persisted by
 * /api/paystack/initiate before the popup opened), the paid amount is
 * checked against the intent's locked expected amount, the buyer is
 * bound to the transaction, and the pack is minted via the
 * service-role-only topup_subscription_for RPC. Idempotent per
 * reference — re-posting a reference (e.g. after re-opening the app)
 * returns the subscription it already created, which is also the
 * recovery path for a payment whose tab closed early.
 */

import { userClient } from "@/lib/api-auth";
import { activatePaystackPayment } from "@/lib/paystack-activate";

export async function POST(request: Request) {
  if (!process.env.PAYSTACK_SECRET_KEY) {
    return Response.json(
      { ok: false, error: "Payments are not configured yet." },
      { status: 500 }
    );
  }

  let body: { reference?: string; planId?: string; promoCode?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid request." }, { status: 400 });
  }
  const reference = body.reference?.trim();
  if (!reference) {
    return Response.json(
      { ok: false, error: "Missing payment reference." },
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

  const result = await activatePaystackPayment({
    reference,
    callerUserId: auth.userId,
    userSb: auth.sb,
    planId: body.planId?.trim() || undefined,
    promoCode: body.promoCode?.trim().toUpperCase() || null,
  });
  if (!result.ok) {
    return Response.json(
      { ok: false, error: result.error ?? "Payment verification failed." },
      { status: result.status }
    );
  }
  return Response.json({
    ok: true,
    subscriptionId: result.subscriptionId,
    duplicate: result.duplicate ?? false,
  });
}
