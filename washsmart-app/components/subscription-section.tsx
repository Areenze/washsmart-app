"use client";

/* SubscriptionSection — plans + current subscription management.
 * Used inline on /app (continuous scroll) and as the body of the
 * /app/subscription route. */

import { useEffect, useState } from "react";
import Link from "next/link";
import { Badge, Card, Reveal } from "@/components/ui";
import {
  fmtDate,
  getExtrasStatus,
  getMySubscription,
  getPlans,
  getVehicles,
  isCategoryPricingActive,
  planPerkLines,
  type ExtrasStatus,
} from "@/lib/db/store";
import type { Plan, Subscription } from "@/lib/db/types";
import { PROMO_NOTE, PROMO_NOTE_CATEGORY, promoSavingPerWash, standardAmount } from "@/lib/promo";
import { planPriceForCategory } from "@/lib/category-pricing";
import {
  largestVehicleClass,
  VEHICLE_CLASS_LABEL,
  type VehicleClass,
} from "@/lib/vehicle-class";

export function SubscriptionSection() {
  const [plans, setPlans] = useState<Plan[]>([]);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [extras, setExtras] = useState<ExtrasStatus | null>(null);
  // m-2: a failed plan load showed an empty grid forever — error + retry.
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // Category pricing (migration_055): each plan prices at the
  // buyer's largest COVERED car category under that plan's car-cap
  // (audit 2026-12-24 item 8) — vehicle classes in registration order.
  const [categoryActive, setCategoryActive] = useState(false);
  const [vehicleClasses, setVehicleClasses] = useState<VehicleClass[]>([]);

  useEffect(() => {
    (async () => {
      setLoadError(false);
      try {
        const [loadedPlans, loadedSubscription] = await Promise.all([
          getPlans(),
          getMySubscription(),
        ]);
        setPlans(loadedPlans);
        setSubscription(loadedSubscription);
      } catch {
        setLoadError(true);
        return;
      }
      setExtras(await getExtrasStatus().catch(() => null));
      const active = await isCategoryPricingActive().catch(() => false);
      setCategoryActive(active);
      if (active) {
        const vehicles = await getVehicles().catch(() => []);
        setVehicleClasses(vehicles.map((v) => v.bodyClass));
      }
    })();
  }, [loadAttempt]);

  return (
    <div>
      {subscription && (
        <Card className="mb-8">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="text-sm text-gray-400">Current plan</p>
              <h2 className="mt-1 text-2xl font-bold">
                {subscription.planName} · {subscription.price} / 30 days
              </h2>
              <p className="mt-1 text-sm text-gray-400">
                {subscription.washesRemaining} of {subscription.washesTotal}{" "}
                washes left · expires {fmtDate(subscription.expiresAt)}
                {categoryActive && subscription.pricedCategory
                  ? ` · priced for ${VEHICLE_CLASS_LABEL[subscription.pricedCategory]}`
                  : ""}
              </p>
              {extras?.eligible &&
                (extras.available ? (
                  <p className="mt-1 text-sm font-semibold text-[#48d87c]">
                    ⭐ Extras session available this cycle — engine wash,
                    interior wipe, tyre shine &amp; vacuuming
                  </p>
                ) : (
                  <p className="mt-1 text-sm text-gray-400">
                    ⭐ Extras session used
                    {extras.usedAt ? ` ${fmtDate(extras.usedAt)}` : ""} —
                    back again next cycle
                  </p>
                ))}
            </div>
            <Badge>ACTIVE</Badge>
          </div>
        </Card>
      )}

      <div className="text-center">
        <h2 className="text-4xl font-bold">
          {subscription ? "Change Your Plan" : "Choose Your Subscription"}
        </h2>
        <p className="mt-3 text-gray-400">Simple plans for every lifestyle.</p>
        {categoryActive && (
          <p className="mx-auto mt-2 max-w-xl text-sm text-gray-400">
            Prices below are set by your largest car covered on each
            plan. One credit washes any car covered by your plan.
          </p>
        )}
      </div>

      {loadError && plans.length === 0 ? (
        <div className="mx-auto mt-10 max-w-md rounded-3xl bg-[#111a14] p-7 text-center shadow-sm">
          <p className="font-bold">Couldn&apos;t load the plans.</p>
          <p className="mt-2 text-sm text-gray-400">
            Check your connection and try again.
          </p>
          <button
            onClick={() => setLoadAttempt((a) => a + 1)}
            className="mt-5 w-full rounded-full bg-[#20a957] py-3 font-bold text-white transition-all duration-200 hover:bg-[#1a8a47]"
          >
            Try again
          </button>
        </div>
      ) : (
      <div className="mt-10 grid gap-5 md:grid-cols-2 lg:grid-cols-4">
        {plans.map((plan, i) => {
          const isCurrent = subscription?.planId === plan.id;
          const dimmed = !!subscription && !isCurrent;
          const planCategory =
            largestVehicleClass(vehicleClasses.slice(0, plan.carLimit)) ??
            "saloon";
          const displayAmount = categoryActive
            ? planPriceForCategory(plan, planCategory)
            : plan.amount;
          const saving = categoryActive
            ? promoSavingPerWash(planCategory) * plan.washes
            : 0;
          return (
            <Reveal key={plan.id} delay={i * 150}>
            <div
              className={`relative rounded-3xl bg-[#111a14] p-7 transition-opacity ${
                isCurrent
                  ? "border-2 border-[#20a957] shadow-[0_0_40px_8px_rgb(32_169_87/0.28)]"
                  : plan.popular
                    ? "border-2 border-[#20a957]/50 shadow-[0_0_40px_8px_rgb(32_169_87/0.12)]"
                    : "border border-white/10 shadow-[0_0_32px_5px_rgb(0_0_0/0.28)]"
              } ${dimmed ? "opacity-60" : ""}`}
            >
              {isCurrent ? (
                <div className="absolute right-5 top-5 rounded-full bg-[#20a957] px-3 py-1 text-xs font-bold text-white">
                  CURRENT PLAN
                </div>
              ) : (
                plan.popular && (
                  <div className="absolute right-5 top-5 rounded-full bg-[#20a957]/80 px-3 py-1 text-xs font-bold text-white">
                    MOST POPULAR
                  </div>
                )
              )}
              <h3 className="text-xl font-bold">{plan.name}</h3>
              <div className="mt-5 text-4xl font-bold">
                ₦{displayAmount.toLocaleString("en-NG")}{" "}
                {saving > 0 && (
                  <span className="align-middle text-lg font-semibold text-gray-500 line-through">
                    ₦{standardAmount(displayAmount, plan.washes, planCategory).toLocaleString("en-NG")}
                  </span>
                )}
                <span className="text-sm font-normal text-gray-400">/30 days</span>
              </div>
              {categoryActive && (
                <p className="mt-1 text-sm text-gray-400">
                  {VEHICLE_CLASS_LABEL[planCategory]} category
                </p>
              )}
              {saving > 0 && (
                <p className="mt-2">
                  <span className="inline-block rounded-full bg-[#20a957]/10 px-3 py-1 text-xs font-bold text-[#48d87c]">
                    🎉 PROMO PRICE — SAVE ₦{saving.toLocaleString("en-NG")}
                  </span>
                </p>
              )}
              <div className="mt-6 space-y-3 text-sm">
                {planPerkLines(plan).map((line) => (
                  <p key={line}>
                    <span className="font-bold text-[#48d87c]">✓</span> {line}
                  </p>
                ))}
                <p><span className="font-bold text-[#48d87c]">✓</span> Approved partner locations</p>
                <p><span className="font-bold text-[#48d87c]">✓</span> Digital wash tracking</p>
              </div>
              {isCurrent ? (
                <div className="mt-8 w-full rounded-xl bg-[#20a957]/10 py-3 text-center font-bold text-[#48d87c]">
                  Current Plan
                </div>
              ) : (
                <Link
                  href={`/app/checkout?plan=${plan.id}`}
                  className="mt-8 block w-full rounded-full bg-[#20a957] py-3 transition-all duration-200 hover:bg-[#1a8a47] text-center font-bold text-white"
                >
                  {subscription ? "Switch to This Plan" : "Subscribe Now"}
                </Link>
              )}
            </div>
            </Reveal>
          );
        })}
      </div>
      )}

      <p className="mx-auto mt-8 max-w-2xl text-center text-sm font-semibold text-[#48d87c]">
        {categoryActive ? PROMO_NOTE_CATEGORY : PROMO_NOTE}
      </p>

      <p className="mt-2 text-center text-xs text-gray-500">
        🎁 Know a car owner?{" "}
        <Link href="/app/profile" className="font-bold text-[#48d87c]">
          Refer a friend, earn free washes →
        </Link>
      </p>
    </div>
  );
}
