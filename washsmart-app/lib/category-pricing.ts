/* Category pricing (Mm approved 2026-12-22, migration_055).
 *
 * Promo per-wash prices by vehicle category. The plans table keeps
 * the SALOON anchor amount (Basic ₦10,000 … Premium Plus ₦25,000);
 * a plan's price in another category is:
 *
 *   washes × per-wash(category) + perks premium
 *
 * where perks premium = plan.amount − washes × ₦2,500 (0 for every
 * tier except Premium Plus, where it is the flat ₦5,000 extras/perks
 * premium). Saloon therefore reproduces today's prices exactly.
 *
 * These constants are mirrored in the category_pricing table seeded
 * by migration_055, which is the SQL-side authority inside the mint /
 * redeem RPCs. The API routes compute expected amounts from these
 * constants (never from a client-sent amount) and only apply
 * category pricing once the migration is detected — before that,
 * every price is exactly today's saloon anchor.
 *
 * Standard (post-promo) prices are recorded in the decision sheet
 * only and are NOT implemented here; promo stays live. */

import {
  VEHICLE_CLASS_RANK,
  type VehicleClass,
} from "./vehicle-class";

export const CATEGORY_PER_WASH: Record<VehicleClass, number> = {
  compact: 2000,
  saloon: 2500,
  suv: 3000,
  large: 3500,
};

export const CATEGORY_PARTNER_RATE: Record<VehicleClass, number> = {
  compact: 1500,
  saloon: 2000,
  suv: 2500,
  large: 3000,
};

/** Saloon anchor per-wash price the plans table amounts encode. */
export const ANCHOR_PER_WASH = 2500;

/** Plan price (₦) for a category, from the plan's saloon anchor. */
export function planPriceForCategory(
  plan: { amount: number; washes: number },
  category: VehicleClass
): number {
  const perksPremium = plan.amount - plan.washes * ANCHOR_PER_WASH;
  return plan.washes * CATEGORY_PER_WASH[category] + perksPremium;
}

/**
 * Top-up owed when credits priced at `from` will wash a car in the
 * larger category `to`: per-wash difference × credits. Zero when
 * `to` is not larger.
 */
export function categoryTopup(
  from: VehicleClass,
  to: VehicleClass,
  credits: number
): number {
  if (VEHICLE_CLASS_RANK[to] <= VEHICLE_CLASS_RANK[from]) return 0;
  return (CATEGORY_PER_WASH[to] - CATEGORY_PER_WASH[from]) * Math.max(0, credits);
}

/** Promo discount (₦) against a given price — mirrors
 * validate_promo_code's maths, but against the category price
 * instead of the saloon anchor the RPC uses. */
export function promoDiscountFor(
  kind: string,
  value: number,
  price: number
): number {
  if (kind === "percent") return Math.min(Math.round((price * value) / 100), price);
  if (kind === "fixed") return Math.min(value, price);
  return 0;
}

/* ---------- migration_055 detection (fail-soft gate) ----------
 * Category pricing activates only once the category_pricing table
 * exists. Until Mm runs migration_055 every caller must behave
 * exactly as before: saloon anchor prices, 2-class pickers, legacy
 * RPC signatures. Only a positive probe is cached, so a server
 * process started before the migration notices it on the next
 * request — no redeploy needed after Mm runs it. */

let probeCache: boolean | null = null;

export async function categoryPricingActive(sb: {
  from: (table: string) => any;
}): Promise<boolean> {
  if (probeCache) return true;
  try {
    const { error } = await sb
      .from("category_pricing")
      .select("category")
      .limit(1);
    // Cache only the positive: a server process started before the
    // migration must notice it without waiting for a redeploy.
    if (!error) probeCache = true;
    return !error;
  } catch {
    return false;
  }
}

/** Test/SSR escape hatch — not used in production paths. */
export function resetCategoryPricingProbe(): void {
  probeCache = null;
}

/* ---------- migration_058 detection (integrity locks) ----------
 * Plan car-cap enforcement + raise-only category activate only
 * once migration_058 has run. Until then the UI must behave
 * exactly as before (chips freely tappable, no not-covered state,
 * no checkout cap warning). Same fail-soft pattern as above: only
 * a positive probe is cached. */

let locksProbeCache: boolean | null = null;

export async function integrityLocksActive(sb: {
  rpc: (fn: string) => PromiseLike<{ data: unknown; error: unknown }>;
}): Promise<boolean> {
  if (locksProbeCache) return true;
  try {
    const { data, error } = await sb.rpc("integrity_locks_active");
    if (!error && data === true) locksProbeCache = true;
    return !error && data === true;
  } catch {
    return false;
  }
}
