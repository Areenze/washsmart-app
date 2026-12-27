/* POST /api/paystack/webhook — Paystack server-to-server callback (B1).
 *
 * Registered in the Paystack dashboard (Settings → API Keys & Webhooks).
 * While the launch gate is DOWN, /api/* on washsmart.ng is rewritten to
 * the holding page, so register the always-ungated deployment host:
 *   https://washsmart-alpha.vercel.app/api/paystack/webhook
 * (The apex URL works too once the gate is lifted.)
 *
 * Events handled (names verified against Paystack's webhook docs,
 * 2026-12-24):
 *  - charge.success: same activation as /api/paystack/verify
 *    (lib/paystack-activate.ts) from the persisted payment intent —
 *    a subscriber who paid and closed the tab still gets their pack.
 *  - refund.processed: record a payment flag + freeze the pack
 *    (migration_062) so refunded credits cannot be washed.
 *  - charge.dispute.create / .remind: flag + freeze pre-settlement.
 *  - charge.dispute.resolve: flag + unfreeze (unless refunded).
 * Flags are idempotent per (kind, reference), so replays are safe.
 *
 * Signature: HMAC-SHA512 of the raw body with the Paystack secret key,
 * compared in constant time. Anything else is rejected.
 */

import { createHmac, timingSafeEqual } from "crypto";
import { activatePaystackPayment } from "@/lib/paystack-activate";
import { adminClient } from "@/lib/supabase-admin";
import {
  recordPaymentFlag,
  type PaymentFlagKind,
} from "@/lib/payment-flags";

const FLAG_EVENTS: Record<string, PaymentFlagKind> = {
  "refund.processed": "refund_processed",
  "charge.dispute.create": "dispute_open",
  "charge.dispute.remind": "dispute_open",
  "charge.dispute.resolve": "dispute_resolved",
};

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

  let payload: { event?: string; data?: Record<string, any> };
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response("invalid payload", { status: 400 });
  }

  const event = payload.event ?? "";
  const data = payload.data ?? {};

  if (event === "charge.success" && data.reference) {
    const result = await activatePaystackPayment({
      reference: data.reference,
    });
    // Log failures for reconciliation, but still 200: Paystack retries
    // webhooks on non-200, and activation is idempotent — a retry is
    // safe and desirable. Persistent failures surface in these logs
    // and, since migration_062, as refund-due flags in admin.
    if (!result.ok) {
      console.error("paystack webhook: activation not completed", {
        reference: data.reference,
        status: result.status,
        error: result.error,
      });
      // Non-200 so Paystack redelivers (audit 2026-12-27): returning
      // 200 here killed retries and stranded paid-but-not-activated
      // charges on a log line. Activation is idempotent, so
      // redelivery is safe. Permanent refusals (402 amount/promo)
      // are flagged refund-due inside activation — no retry helps.
      if (result.status >= 500) return new Response("retry", { status: 500 });
    }
    return new Response("ok", { status: 200 });
  }

  // Dispute resolution outcome (audit 2026-12-27): Paystack's
  // resolution is "merchant-accepted" (merchant lost / refunded —
  // keep the pack frozen like a refund) or "declined" (merchant won
  // — unfreeze). The old mapping unfroze on EVERY resolve. Unknown
  // or missing resolution fails safe: stay frozen.
  let flagKind = FLAG_EVENTS[event];
  if (event === "charge.dispute.resolve") {
    const resolution = String(data.resolution ?? "");
    flagKind =
      resolution === "declined"
        ? "dispute_resolved"
        : resolution === "merchant-accepted"
          ? "refund_processed"
          : "dispute_open";
    if (flagKind === "dispute_open") {
      console.error("paystack webhook: dispute resolve, unknown resolution", {
        resolution,
      });
    }
  }
  if (flagKind) {
    // Refund/dispute payloads nest the original transaction; fall
    // back to top-level reference fields across payload versions.
    const reference =
      data.transaction?.reference ??
      data.reference ??
      data.transaction_reference ??
      null;
    if (!reference) {
      console.error("paystack webhook: flag event without reference", {
        event,
      });
      return new Response("ok", { status: 200 });
    }
    const admin = adminClient();
    if (!admin) {
      console.error("paystack webhook: service role not configured");
      return new Response("not configured", { status: 500 });
    }
    const amountKobo = Number(
      data.amount ?? data.transaction?.amount ?? NaN
    );
    const recorded = await recordPaymentFlag(admin, {
      reference: String(reference),
      kind: flagKind,
      amount: Number.isFinite(amountKobo)
        ? Math.round(amountKobo / 100)
        : null,
      reason: String(data.reason ?? data.status ?? event),
    });
    // Non-200 makes Paystack redeliver (72-hour window) — desirable
    // if migration_062 has not run yet or the DB blipped. Recording
    // is idempotent, so redelivery never duplicates the flag.
    if (!recorded) return new Response("flag failed", { status: 500 });
  }

  return new Response("ok", { status: 200 });
}
