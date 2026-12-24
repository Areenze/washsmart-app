/* Payment issue flags (migration_062, audit item 10 — 2026-12-24).
 *
 * Paid money must never strand silently: whenever activation cannot
 * honour a verified Paystack charge (top-up underpaid on recompute,
 * mint failure, stale discount, amount/email mismatch, rollover
 * top-up shortfall), and whenever Paystack reports a refund or
 * dispute, a payment_flags row is recorded via the service-role RPC
 * flag_payment_issue. Admins see flags on /admin/payments and get an
 * admin notification; refund/dispute kinds freeze the pack.
 *
 * Idempotent per (kind, reference) in the database, so webhook
 * replays and activation retries never duplicate a flag.
 *
 * Fail-soft before migration_062 runs: the RPC does not exist yet,
 * so we log loudly and return false instead of breaking activation.
 * The webhook treats a false return as retryable (500) so Paystack
 * redelivers within its 72-hour window once 062 is in.
 */

export type PaymentFlagKind =
  | "refund_due"
  | "refund_processed"
  | "dispute_open"
  | "dispute_resolved";

export async function recordPaymentFlag(
  admin: any,
  opts: {
    reference: string;
    kind: PaymentFlagKind;
    /** Naira, when known. */
    amount?: number | null;
    reason: string;
  }
): Promise<boolean> {
  try {
    const { error } = await admin.rpc("flag_payment_issue", {
      p_reference: opts.reference,
      p_kind: opts.kind,
      p_amount: opts.amount ?? null,
      p_reason: opts.reason,
    });
    if (error) {
      console.error("payment flag: record failed (migration_062 run?)", {
        reference: opts.reference,
        kind: opts.kind,
        code: (error as { code?: string }).code ?? "unknown",
      });
      return false;
    }
    return true;
  } catch {
    console.error("payment flag: record threw", {
      reference: opts.reference,
      kind: opts.kind,
    });
    return false;
  }
}
