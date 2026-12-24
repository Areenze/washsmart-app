/* Launch promo vs standard pricing.
 * Promo per wash (live, Mm 2026-12-22): Compact ₦2,000 · Saloon ₦2,500 ·
 * SUV/Crossover ₦3,000 · Large ₦3,500.
 * Standard per wash (Mm 2026-12-24): Compact ₦2,000 · Saloon ₦2,500 ·
 * SUV/Crossover ₦3,500 · Large ₦4,000 — so promo saves ₦500/wash on
 * SUV/Large only; Compact/Saloon promo price IS the standard price.
 * Amounts in the plans table stay at promo until Mm directs the reprice;
 * these helpers only drive the display. */

import type { VehicleClass } from "@/lib/vehicle-class";

export const PROMO_PER_WASH = 2500;
export const STANDARD_PER_WASH = 2500;

export const PROMO_PER_WASH_BY_CATEGORY: Record<VehicleClass, number> = {
  compact: 2000,
  saloon: 2500,
  suv: 3000,
  large: 3500,
};

export const STANDARD_PER_WASH_BY_CATEGORY: Record<VehicleClass, number> = {
  compact: 2000,
  saloon: 2500,
  suv: 3500,
  large: 4000,
};

/* Promo saving per wash for a category (0 for Compact/Saloon). */
export function promoSavingPerWash(category?: VehicleClass | null): number {
  if (!category) return 0;
  return (
    STANDARD_PER_WASH_BY_CATEGORY[category] -
    PROMO_PER_WASH_BY_CATEGORY[category]
  );
}

export function standardAmount(
  amount: number,
  washes: number,
  category?: VehicleClass | null
): number {
  return amount + promoSavingPerWash(category) * washes;
}

export const PROMO_NOTE =
  "🎉 Launch promo — plans start at ₦2,500 per wash. Offer valid for the promo period: the first 100 subscribers, with the promo price locked for your first 3 cycles.";

/* Category pricing (migration_055, Mm 2026-12-22; standard revised
 * 2026-12-24): promo saves ₦500/wash on SUV/Large only.
 * Shown instead of PROMO_NOTE once category pricing is live. */
export const PROMO_NOTE_CATEGORY =
  "🎉 Launch promo — per wash: Compact ₦2,000 · Saloon ₦2,500 · SUV / Crossover ₦3,000 · Large ₦3,500. SUV and Large are ₦500 under the standard price. Offer valid for the promo period: the first 100 subscribers, with the promo price locked for your first 3 cycles.";
