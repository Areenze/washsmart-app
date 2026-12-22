/* Launch promo pricing (Mm, 2026-12-07): the current plan prices are
 * the PROMO price — ₦2,500 per wash. The standard price is ₦3,000 per
 * wash, so every plan's standard amount is its promo amount + ₦500
 * per wash (Premium Plus: ₦25,000 promo → ₦29,000 standard, its extras
 * premium included in both). Amounts in the plans table stay at promo
 * until Mm directs the reprice; these helpers only drive the display. */

export const PROMO_PER_WASH = 2500;
export const STANDARD_PER_WASH = 3000;

export function standardAmount(amount: number, washes: number): number {
  return amount + (STANDARD_PER_WASH - PROMO_PER_WASH) * washes;
}

export const PROMO_NOTE =
  "🎉 Launch promo — plans start at ₦2,500 per wash instead of the standard ₦3,000, with ₦500 off every wash. Offer valid for the promo period: the first 100 subscribers, with the promo price locked for your first 3 cycles.";

/* Category pricing (migration_055, Mm 2026-12-22): promo per-wash by
 * vehicle category — Compact ₦2,000 · Saloon ₦2,500 · SUV/Crossover
 * ₦3,000 · Large ₦3,500 — each ₦500/wash under its standard price.
 * Shown instead of PROMO_NOTE once category pricing is live. */
export const PROMO_NOTE_CATEGORY =
  "🎉 Launch promo — per wash: Compact ₦2,000 · Saloon ₦2,500 · SUV / Crossover ₦3,000 · Large ₦3,500, each ₦500 under the standard price. Offer valid for the promo period: the first 100 subscribers, with the promo price locked for your first 3 cycles.";
