/* Atomic promo-redemption claim (money-integrity fix, 2026-12-24).
 *
 * Before this, checkout minted first and recorded the redemption
 * best-effort afterwards: concurrent requests with one 100%-off
 * code could ALL mint before any redemption row existed.
 *
 * The claim runs BEFORE the mint through record_promo_redemption_for
 * (migration_035), which in one transaction conditionally bumps
 * promo_codes.used_count (max_uses cap) and inserts the
 * promo_redemptions row (UNIQUE promo_id+subscriber_id). Exactly one
 * concurrent request wins; the losers get an error and must not mint
 * (free route) — the paid path honours money already taken and logs
 * instead (see lib/paystack-activate.ts).
 *
 * If the mint then fails, releasePromoClaim compensates: delete the
 * redemption row and decrement used_count (compare-and-swap, since
 * PostgREST cannot express used_count = used_count - 1).
 */

export type PromoClaim =
  | { ok: true }
  | { ok: false; reason: "already_used" | "exhausted" | "inactive" | "error" };

export async function claimPromoRedemption(
  admin: any,
  promoId: string,
  userId: string
): Promise<PromoClaim> {
  const { error } = await admin.rpc("record_promo_redemption_for", {
    p_promo_id: promoId,
    p_user_id: userId,
    p_payment_id: null,
  });
  if (!error) return { ok: true };
  const msg = String(error.message ?? "");
  if (error.code === "23505" || msg.includes("promo_redemptions")) {
    return { ok: false, reason: "already_used" };
  }
  if (msg.includes("fully redeemed")) return { ok: false, reason: "exhausted" };
  if (msg.includes("not active")) return { ok: false, reason: "inactive" };
  console.error("promo claim failed", { code: error.code, msg });
  return { ok: false, reason: "error" };
}

/** Link a claimed redemption to the payment row the mint recorded. */
export async function linkPromoClaimPayment(
  admin: any,
  promoId: string,
  userId: string,
  reference: string
): Promise<void> {
  try {
    const { data: payRow } = await admin
      .from("payments")
      .select("id")
      .eq("reference", reference)
      .maybeSingle();
    if (payRow?.id) {
      await admin
        .from("promo_redemptions")
        .update({ payment_id: payRow.id })
        .eq("promo_id", promoId)
        .eq("subscriber_id", userId);
    }
  } catch {
    /* linkage is bookkeeping; the claim itself already stands */
  }
}

/** Undo a claim whose mint failed, so the subscriber can retry. */
export async function releasePromoClaim(
  admin: any,
  promoId: string,
  userId: string
): Promise<void> {
  try {
    await admin
      .from("promo_redemptions")
      .delete()
      .eq("promo_id", promoId)
      .eq("subscriber_id", userId);
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data: row } = await admin
        .from("promo_codes")
        .select("used_count")
        .eq("id", promoId)
        .maybeSingle();
      const current = Number(row?.used_count ?? 0);
      if (current <= 0) break;
      const { data: updated } = await admin
        .from("promo_codes")
        .update({ used_count: current - 1 })
        .eq("id", promoId)
        .eq("used_count", current)
        .select("id");
      if (updated && updated.length > 0) break;
    }
  } catch (e) {
    console.error("promo claim release failed", e);
  }
}
