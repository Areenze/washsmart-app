/* POST /api/paystack/webhook — Paystack server-to-server callback (B1).
 *
 * Registered in the Paystack dashboard (Settings → API Keys & Webhooks).
 * While the launch gate is DOWN, /api/* on washsmart.ng is rewritten to
 * the holding page, so register the always-ungated deployment host:
 *   https://washsmart-alpha.vercel.app/api/paystack/webhook
 * (The apex URL works too once the gate is lifted.)
 *
 * On charge.success we run the same activation as /api/paystack/verify
 * (lib/paystack-activate.ts) from the persisted payment intent — so a
 * subscriber who paid and closed the tab still gets their pack.
 * Signature: HMAC-SHA512 of the raw body with the Paystack secret key,
 * compared in constant time. Anything else is rejected.
 */

import { createHmac, timingSafeEqual } from "crypto";
import { activatePaystackPayment } from "@/lib/paystack-activate";

export async function POST(request: Request) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) return new Response("not configured", { status: 500 });

  const raw = await request.text();
  const signature = request.headers.get("x-paystack-signature") ?? "";
  const expected = createHmac("sha512", secret).update(raw).digest("hex");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return new Response("invalid signature", { status: 401 });
  }

  let payload: { event?: string; data?: { reference?: string } };
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response("invalid payload", { status: 400 });
  }

  if (payload.event === "charge.success" && payload.data?.reference) {
    const result = await activatePaystackPayment({
      reference: payload.data.reference,
    });
    // Log failures for reconciliation, but still 200: Paystack retries
    // webhooks on non-200, and activation is idempotent — a retry is
    // safe and desirable. Persistent failures surface in these logs.
    if (!result.ok) {
      console.error("paystack webhook: activation not completed", {
        reference: payload.data.reference,
        status: result.status,
        error: result.error,
      });
    }
  }
  return new Response("ok", { status: 200 });
}
