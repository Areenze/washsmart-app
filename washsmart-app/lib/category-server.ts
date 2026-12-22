/* Server-side category pricing authority (migration_055).
 *
 * API routes NEVER trust a client-sent amount or category: the
 * buyer's priced category is derived here from their registered
 * vehicles, the plan price from lib/category-pricing constants, and
 * any rollover top-up from the live pack's priced category and
 * remaining credits. The mint RPC re-derives the price from the
 * category_pricing table, so a drift between these constants and
 * the table surfaces as an amount mismatch, not a silent undercharge.
 *
 * Everything here is gated on categoryPricingActive(): before
 * migration_055 runs, callers must use the legacy saloon-anchor
 * amounts and legacy RPC signatures exactly as before. */

import {
  categoryPricingActive,
  categoryTopup,
  planPriceForCategory,
} from "@/lib/category-pricing";
import {
  isVehicleClass,
  largestVehicleClass,
  type VehicleClass,
} from "@/lib/vehicle-class";

export interface BuyerPricing {
  active: boolean;
  /** Largest registered category (pending cars included). */
  category: VehicleClass;
  /** Plan price at that category (saloon anchor when inactive). */
  price: number;
  /** Rollover top-up owed on this purchase (0 when inactive). */
  rolloverTopup: number;
  rolledCredits: number;
}

interface LivePack {
  id: string;
  plan_id: string;
  washes_remaining: number;
  priced_category: string | null;
  renews_at: string;
}

/** Live paid pack, or grace-window expired pack with credits left —
 * the rollover source topup_subscription_for will use. */
async function rolloverSource(
  admin: any,
  userId: string
): Promise<LivePack | null> {
  const nowIso = new Date().toISOString();
  const { data: live } = await admin
    .from("subscriptions")
    .select("id,plan_id,washes_remaining,priced_category,renews_at")
    .eq("owner_id", userId)
    .eq("status", "active")
    .gt("renews_at", nowIso)
    .not("plan_id", "in", '("referral","gift")')
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (live) return live as LivePack;

  const { data: old } = await admin
    .from("subscriptions")
    .select("id,plan_id,washes_remaining,priced_category,renews_at")
    .eq("owner_id", userId)
    .in("status", ["active", "expired"])
    .lte("renews_at", nowIso)
    .gt("washes_remaining", 0)
    .not("plan_id", "in", '("referral","gift")')
    .order("renews_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!old) return null;
  const { data: oldPlan } = await admin
    .from("plans")
    .select("grace_days")
    .eq("id", (old as LivePack).plan_id)
    .maybeSingle();
  const graceMs = Number(oldPlan?.grace_days ?? 0) * 86_400_000;
  if (new Date((old as LivePack).renews_at).getTime() + graceMs <= Date.now()) {
    return null;
  }
  return old as LivePack;
}

export async function buyerPricing(
  admin: any,
  userId: string,
  plan: { amount: number; washes: number }
): Promise<BuyerPricing> {
  const active = await categoryPricingActive(admin);
  if (!active) {
    return {
      active,
      category: "saloon",
      price: plan.amount,
      rolloverTopup: 0,
      rolledCredits: 0,
    };
  }
  const { data: vehicles } = await admin
    .from("vehicles")
    .select("body_class")
    .eq("owner_id", userId)
    .is("removed_at", null);
  const category =
    largestVehicleClass(
      ((vehicles ?? []) as any[]).map((v) =>
        isVehicleClass(v.body_class) ? v.body_class : null
      )
    ) ?? "saloon";
  const price = planPriceForCategory(plan, category);

  let rolloverTopup = 0;
  let rolledCredits = 0;
  const source = await rolloverSource(admin, userId);
  if (source && isVehicleClass(source.priced_category)) {
    rolledCredits = Math.max(0, source.washes_remaining ?? 0);
    rolloverTopup = categoryTopup(source.priced_category, category, rolledCredits);
    if (rolloverTopup === 0) rolledCredits = 0;
  }
  return { active, category, price, rolloverTopup, rolledCredits };
}

/** Mid-cycle category top-up quote for one pending vehicle. */
export async function vehicleTopupQuote(
  admin: any,
  userId: string,
  vehicleId: string
): Promise<
  | { ok: true; category: VehicleClass; amount: number; credits: number; planId: string }
  | { ok: false; status: number; error: string }
> {
  if (!(await categoryPricingActive(admin))) {
    return { ok: false, status: 409, error: "Category pricing is not active yet." };
  }
  const { data: vehicle } = await admin
    .from("vehicles")
    .select("id,body_class,pending_activation,removed_at")
    .eq("id", vehicleId)
    .eq("owner_id", userId)
    .maybeSingle();
  if (!vehicle || vehicle.removed_at) {
    return { ok: false, status: 404, error: "Vehicle not found." };
  }
  if (!vehicle.pending_activation) {
    return { ok: false, status: 409, error: "This car is already covered by your plan." };
  }
  const category: VehicleClass = isVehicleClass(vehicle.body_class)
    ? vehicle.body_class
    : "saloon";
  const nowIso = new Date().toISOString();
  const { data: pack } = await admin
    .from("subscriptions")
    .select("id,plan_id,washes_remaining,priced_category")
    .eq("owner_id", userId)
    .eq("status", "active")
    .gt("renews_at", nowIso)
    .not("plan_id", "in", '("referral","gift")')
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!pack) {
    return {
      ok: false,
      status: 409,
      error: "No active plan — this car activates when you next subscribe.",
    };
  }
  const from: VehicleClass = isVehicleClass(pack.priced_category)
    ? pack.priced_category
    : "saloon";
  const credits = Math.max(0, pack.washes_remaining ?? 0);
  return {
    ok: true,
    category,
    amount: categoryTopup(from, category, credits),
    credits,
    planId: pack.plan_id,
  };
}
