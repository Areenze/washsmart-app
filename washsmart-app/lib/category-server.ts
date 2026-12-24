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
  CATEGORY_PER_WASH,
  categoryPricingActive,
  categoryTopup,
  planPriceForCategory,
} from "@/lib/category-pricing";
import {
  isVehicleClass,
  largestVehicleClass,
  VEHICLE_CLASS_RANK,
  type VehicleClass,
} from "@/lib/vehicle-class";

export interface BuyerPricing {
  active: boolean;
  /** Largest COVERED category under the plan being bought (first
   * carLimit registered cars, audit 2026-12-24 item 8) — an over-cap
   * car that cannot wash on the plan must not inflate its price. */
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

const PLAN_CAR_LIMIT_FALLBACK: Record<string, number> = {
  basic: 1,
  standard: 2,
  premium: 3,
  premium_plus: 4,
};

export async function buyerPricing(
  admin: any,
  userId: string,
  plan: { amount: number; washes: number; carLimit?: number | null }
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
    .is("removed_at", null)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  // Covered set = first carLimit cars in registration order — the
  // same computed set vehicle_covered() enforces at redeem
  // (migration_058). No cap supplied → legacy largest-registered.
  const cap =
    plan.carLimit != null && plan.carLimit > 0 ? plan.carLimit : null;
  const covered = cap ? ((vehicles ?? []) as any[]).slice(0, cap) : (vehicles ?? []);
  const category =
    largestVehicleClass(
      (covered as any[]).map((v) =>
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
  // Item 8: a top-up cannot activate a car outside the plan's
  // car-cap — it would still refuse at redeem. Refuse the quote
  // before any money moves.
  const { data: planRow } = await admin
    .from("plans")
    .select("car_limit")
    .eq("id", pack.plan_id)
    .maybeSingle();
  const cap =
    Number(planRow?.car_limit) > 0
      ? Number(planRow.car_limit)
      : (PLAN_CAR_LIMIT_FALLBACK[pack.plan_id] ?? null);
  if (cap != null) {
    const { data: fleet } = await admin
      .from("vehicles")
      .select("id")
      .eq("owner_id", userId)
      .is("removed_at", null)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true });
    const position = ((fleet ?? []) as any[]).findIndex(
      (v) => v.id === vehicleId
    );
    if (position >= cap) {
      return {
        ok: false,
        status: 409,
        error: `This car is outside your plan's ${cap}-car limit, so a top-up can't activate it. Upgrade your plan or remove an earlier car first.`,
      };
    }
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

/** Post-mint paid-category enforcement (money-integrity fix,
 * 2026-12-24). The pre-060 mint RPC raised priced_category to the
 * largest NON-pending car — and before a first purchase every car
 * is non-pending, so adding a Large car between initiate and
 * payment minted a Large-priced pack for a Compact payment.
 * migration_060 fixes the RPC; this correction makes the live app
 * safe before Mm runs it and is a no-op afterwards: if the minted
 * pack is priced above the category actually paid for, lower it,
 * re-pend the larger cars (top-up/renewal activates them) and fix
 * the recorded payment amount by the category difference. */
export async function enforcePaidCategory(
  admin: any,
  opts: {
    userId: string;
    subscriptionId: string;
    paidCategory: VehicleClass;
    planWashes: number;
    reference: string;
  }
): Promise<void> {
  try {
    const { data: sub } = await admin
      .from("subscriptions")
      .select("id,amount,priced_category")
      .eq("id", opts.subscriptionId)
      .maybeSingle();
    if (!sub || !isVehicleClass(sub.priced_category)) return;
    const minted = sub.priced_category as VehicleClass;
    if (VEHICLE_CLASS_RANK[minted] <= VEHICLE_CLASS_RANK[opts.paidCategory]) {
      return;
    }
    const diff =
      (CATEGORY_PER_WASH[minted] - CATEGORY_PER_WASH[opts.paidCategory]) *
      Math.max(0, opts.planWashes);
    await admin
      .from("subscriptions")
      .update({
        priced_category: opts.paidCategory,
        amount: Math.max(0, Number(sub.amount ?? 0) - diff),
      })
      .eq("id", opts.subscriptionId);
    // Re-pend cars above the paid category. The pending trigger
    // recomputes from the (now corrected) live pack on each write.
    const { data: vehicles } = await admin
      .from("vehicles")
      .select("id,body_class")
      .eq("owner_id", opts.userId)
      .is("removed_at", null);
    for (const v of (vehicles ?? []) as any[]) {
      const cls: VehicleClass = isVehicleClass(v.body_class)
        ? v.body_class
        : "saloon";
      await admin
        .from("vehicles")
        .update({
          pending_activation:
            VEHICLE_CLASS_RANK[cls] > VEHICLE_CLASS_RANK[opts.paidCategory],
        })
        .eq("id", v.id);
    }
    const { data: pay } = await admin
      .from("payments")
      .select("id,amount")
      .eq("reference", opts.reference)
      .maybeSingle();
    if (pay?.id) {
      await admin
        .from("payments")
        .update({ amount: Math.max(0, Number(pay.amount ?? 0) - diff) })
        .eq("id", pay.id);
    }
    console.error("enforcePaidCategory: corrected over-category mint", {
      subscriptionId: opts.subscriptionId,
      minted,
      paidCategory: opts.paidCategory,
    });
  } catch (e) {
    console.error("enforcePaidCategory failed", e);
  }
}
