"use client";

/* /app/checkout/pay?plan=standard — Paystack payment for the signed-in
 * subscriber. Email is already verified by the time they land here
 * (magic-link flow), so this page only handles the money: Paystack Inline
 * popup (public key) → server-side verification (/api/paystack/verify) →
 * subscription activation → vehicle onboarding / dashboard. */

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  getPlanQuote,
  getPlans,
  getProfile,
  getVehicles,
  isIntegrityLocksActive,
  type PlanQuote,
} from "@/lib/db/store";
import { VEHICLE_CLASS_LABEL } from "@/lib/vehicle-class";
import { getSupabase } from "@/lib/db/supabase";
import { validatePromo, type ValidatedPromo } from "@/lib/db/promos";
import type { Plan } from "@/lib/db/types";

const PAYSTACK_KEY = process.env.NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY ?? "";
const TEST_MODE = PAYSTACK_KEY.startsWith("pk_test_");
/* B1: the in-flight payment reference is kept here so that if the tab
 * dies after the charge, re-opening checkout can finish activation
 * (the webhook usually beats us to it — both paths are idempotent). */
const PENDING_REF_KEY = "ws_pending_payment";

declare global {
  interface Window {
    PaystackPop?: any;
  }
}

function loadPaystack(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof window === "undefined") return reject(new Error("No window."));
    if (window.PaystackPop) return resolve();
    const s = document.createElement("script");
    s.src = "https://js.paystack.co/v1/inline.js";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Could not load the payment widget. Check your connection and try again."));
    document.body.appendChild(s);
  });
}

export default function PayPage() {
  return (
    <Suspense
      fallback={
        <section className="mx-auto max-w-xl px-5 py-8">
          <p className="text-gray-400">Loading…</p>
        </section>
      }
    >
      <PayInner />
    </Suspense>
  );
}

function PayInner() {
  const router = useRouter();
  const search = useSearchParams();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [phase, setPhase] = useState<"loading" | "ready" | "opening" | "verifying" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [promoInput, setPromoInput] = useState("");
  const [promo, setPromo] = useState<ValidatedPromo | null>(null);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [promoChecking, setPromoChecking] = useState(false);
  // Tracks whether a payment callback is being verified, so closing the
  // Paystack window mid-verification isn't treated as a cancel.
  const verifyingRef = useRef(false);
  // m-2: retry counter for a failed plan load (see effect below).
  const [loadAttempt, setLoadAttempt] = useState(0);
  // Category pricing quote (migration_055): largest-car price plus
  // any rollover top-up. The server recomputes at initiate.
  const [quote, setQuote] = useState<PlanQuote | null>(null);
  // Integrity locks (migration_058): registered-car count vs the
  // chosen plan's car cap, for the pre-payment warning.
  const [vehicleCount, setVehicleCount] = useState<number | null>(null);
  const [locksActive, setLocksActive] = useState(false);

  useEffect(() => {
    (async () => {
      const planId = search.get("plan") ?? "standard";
      if (!PAYSTACK_KEY) {
        // Online payments not configured — fall back to the demo checkout.
        router.replace(`/app/checkout?plan=${planId}`);
        return;
      }
      setPhase("loading");
      setError(null);
      let foundPlan: Plan | undefined;
      try {
        const plans = await getPlans();
        foundPlan = plans.find((p) => p.id === planId) ?? plans[1] ?? plans[0];
      } catch {
        foundPlan = undefined;
      }
      if (!foundPlan) {
        // m-2: was an infinite "Loading…" — surface it with a retry.
        setError("Couldn't load this plan. Check your connection and try again — no payment has been taken.");
        setPhase("error");
        return;
      }
      setPlan(foundPlan);
      setQuote(await getPlanQuote(foundPlan).catch(() => null));
      isIntegrityLocksActive().then(setLocksActive).catch(() => {});
      getVehicles()
        .then((vs) => setVehicleCount(vs.length))
        .catch(() => setVehicleCount(null));
      try {
        const prof = await getProfile();
        if (!prof) {
          router.replace("/app/login");
          return;
        }
        setEmail(prof.email ?? "");
        setName(prof.name ?? "");
      } catch {
        router.replace("/app/login");
        return;
      }
      setPhase("ready");
      // B1 recovery: a previous visit left a payment reference behind
      // (tab closed mid-verification). If it was charged, verify now
      // and finish activation; if it was never charged, verifyPayment
      // quietly clears it (resume mode).
      try {
        const raw = sessionStorage.getItem(PENDING_REF_KEY);
        if (raw) {
          const pending = JSON.parse(raw) as { reference?: string; planId?: string };
          if (pending.reference && pending.planId === foundPlan?.id) {
            await verifyPayment(pending.reference, true, foundPlan.id);
          } else {
            sessionStorage.removeItem(PENDING_REF_KEY);
          }
        }
      } catch { /* storage unavailable — webhook still covers us */ }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadAttempt]);

  const finalAmount = plan
    ? Math.max(0, (quote?.total ?? plan.amount) - (promo?.discountNaira ?? 0))
    : 0;

  const applyPromo = async () => {
    if (!plan || !promoInput.trim() || promoChecking) return;
    setPromoChecking(true);
    setPromoError(null);
    try {
      const v = await validatePromo(
        promoInput.trim(),
        plan.id,
        quote?.price
      );
      if (!v) {
        setPromo(null);
        setPromoError("That code isn't valid for this plan.");
      } else {
        setPromo(v);
      }
    } catch {
      setPromoError("Could not check that code. Try again.");
    } finally {
      setPromoChecking(false);
    }
  };

  const verifyPayment = async (
    reference: string,
    resume = false,
    planIdOverride?: string
  ) => {
    const activePlanId = planIdOverride ?? plan?.id;
    if (!activePlanId) return;
    verifyingRef.current = true;
    setPhase("verifying");
    setError(null);
    try {
      const { data: sess } = await getSupabase().auth.getSession();
      const token = sess.session?.access_token;
      if (!token) throw new Error("Your session expired. Please log in again.");
      const res = await fetch("/api/paystack/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          reference,
          planId: activePlanId,
          promoCode: promo ? promoInput.trim().toUpperCase() : undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        throw new Error(json.error ?? "Payment verification failed.");
      }
      try {
        sessionStorage.removeItem(PENDING_REF_KEY);
      } catch { /* private mode */ }
      const vs = await getVehicles().catch(() => []);
      router.replace(vs.length > 0 ? "/app" : "/app/onboarding?next=/app");
    } catch (e) {
      const message = e instanceof Error ? e.message : "Payment verification failed.";
      if (resume && /not successful/i.test(message)) {
        // Recovery probe for a payment that was never completed
        // (popup abandoned before charging): not an error — just
        // clear the stale reference and let them pay normally.
        try {
          sessionStorage.removeItem(PENDING_REF_KEY);
        } catch { /* private mode */ }
        setPhase("ready");
        return;
      }
      setError(message);
      setPhase("error");
    } finally {
      verifyingRef.current = false;
    }
  };

  // 100%-off codes: no Paystack charge. The mint runs server-side:
  // /api/checkout/promo re-validates the code and mints via the service
  // role (migration_035) — the browser can never grant itself a plan.
  const redeemFree = async () => {
    if (!plan || !promo) return;
    setPhase("verifying");
    setError(null);
    try {
      const { data: sess } = await getSupabase().auth.getSession();
      const token = sess.session?.access_token;
      if (!token) throw new Error("You need to be signed in.");
      const res = await fetch("/api/checkout/promo", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          planId: plan.id,
          promoCode: promoInput.trim().toUpperCase(),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        throw new Error(json.error ?? "Could not redeem that code.");
      }
      // Fire the first-time welcome (in-app + email); never blocks navigation.
      getSupabase()
        .auth.getSession()
        .then(({ data: sess }) => {
          const token = sess.session?.access_token;
          if (!token) return;
          fetch("/api/welcome", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          }).catch(() => {});
        })
        .catch(() => {});
      const vs = await getVehicles().catch(() => []);
      router.replace(vs.length > 0 ? "/app" : "/app/onboarding?next=/app");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not redeem that code.");
      setPhase("error");
    }
  };

  const startPayment = async () => {
    if (!plan || !PAYSTACK_KEY || phase === "opening" || phase === "verifying") return;
    setError(null);
    setPhase("opening");
    try {
      await loadPaystack();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the payment widget.");
      setPhase("error");
      return;
    }
    // B1/B2/P-M1: open the payment intent on the server FIRST. The
    // server validates the promo, locks the expected amount, persists
    // {reference, buyer, plan, promo} and returns an unguessable
    // reference — the popup charges exactly that amount under that
    // reference, and activation no longer depends on this tab
    // surviving (the webhook can finish it).
    let reference: string;
    let amountKobo: number;
    try {
      const { data: sess } = await getSupabase().auth.getSession();
      const token = sess.session?.access_token;
      if (!token) throw new Error("Your session expired. Please log in again.");
      const res = await fetch("/api/paystack/initiate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          planId: plan.id,
          promoCode: promo ? promoInput.trim().toUpperCase() : undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        throw new Error(json.error ?? "Could not start the payment. Please try again.");
      }
      reference = json.reference as string;
      amountKobo = json.amountKobo as number;
      try {
        sessionStorage.setItem(
          PENDING_REF_KEY,
          JSON.stringify({ reference, planId: plan.id })
        );
      } catch { /* storage unavailable — webhook still covers us */ }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the payment. Please try again.");
      setPhase("error");
      return;
    }
    try {
      const handler = window.PaystackPop.setup({
        key: PAYSTACK_KEY,
        email,
        amount: amountKobo, // Paystack expects kobo — the server-locked amount
        currency: "NGN",
        ref: reference,
        metadata: { plan_id: plan.id, customer_name: name },
        callback: (res: { reference: string }) => verifyPayment(res.reference),
        onClose: () => {
          // Only treat as a cancel if we aren't already verifying a payment.
          if (verifyingRef.current) return;
          setError("Payment window closed — no charge was made. Tap Pay to try again.");
          setPhase("ready");
        },
      });
      handler.openIframe();
    } catch {
      setError("Could not open the payment window. Please try again.");
      setPhase("error");
    }
  };

  if (phase === "loading" || !plan) {
    return (
      <section className="mx-auto max-w-xl px-5 py-8">
        {phase === "error" && !plan ? (
          <div className="rounded-3xl bg-[#111a14] p-7 text-center shadow-sm">
            <p className="font-bold">Couldn&apos;t load this plan.</p>
            <p className="mt-2 text-sm text-gray-400">{error}</p>
            <button
              onClick={() => setLoadAttempt((a) => a + 1)}
              className="mt-5 w-full rounded-full bg-[#20a957] py-3 font-bold text-white transition-all duration-200 hover:bg-[#1a8a47]"
            >
              Try again
            </button>
          </div>
        ) : (
          <p className="text-gray-400">Loading…</p>
        )}
      </section>
    );
  }

  return (
    <section className="mx-auto max-w-xl px-5 py-8">
      <Link
        href="/app/subscription"
        className="mb-5 inline-block text-sm font-semibold text-[#48d87c]"
      >
        ← Back to plans
      </Link>

      <div className="rounded-3xl bg-[#111a14] p-7 shadow-sm">
        <h1 className="text-2xl font-bold">Pay for your plan</h1>
        <p className="mt-1 text-sm text-gray-400">
          {plan.name} Plan · {plan.washes} wash credits, valid 30 days
        </p>
        {TEST_MODE && (
          <p className="mt-3 rounded-xl bg-amber-500/10 p-3 text-xs font-semibold text-amber-200">
            Test mode — no real money will move. Use a Paystack test card.
          </p>
        )}

        <div className="mt-6 rounded-2xl bg-[#20a957]/10 p-5 opacity-90">
          <div className="flex justify-between text-sm">
            <span className="text-gray-400">{plan.name} Plan (30-day credits)</span>
            <span className="font-bold">
              ₦{(quote?.price ?? plan.amount).toLocaleString("en-NG")}
            </span>
          </div>
          {quote?.active && (
            <p className="mt-2 text-xs text-gray-400">
              Priced for your largest covered car category (
              {VEHICLE_CLASS_LABEL[quote.category]}). One credit washes
              any car covered by your plan.
            </p>
          )}
          {quote && quote.rolloverTopup > 0 && (
            <div className="mt-2 flex justify-between text-sm">
              <span className="text-gray-400">
                Category top-up for {quote.rolledCredits} rolled-over
                wash{quote.rolledCredits === 1 ? "" : "es"}
              </span>
              <span className="font-bold">
                ₦{quote.rolloverTopup.toLocaleString("en-NG")}
              </span>
            </div>
          )}
          {promo && promo.kind !== "bonus_washes" && (
            <div className="mt-2 flex justify-between text-sm">
              <span className="text-gray-400">Promo ({promo.label})</span>
              <span className="font-bold text-[#48d87c]">
                −₦{promo.discountNaira.toLocaleString("en-NG")}
              </span>
            </div>
          )}
          {promo && promo.kind === "bonus_washes" && (
            <div className="mt-2 flex justify-between text-sm">
              <span className="text-gray-400">Promo applied</span>
              <span className="font-bold text-[#48d87c]">{promo.label}</span>
            </div>
          )}
          {locksActive &&
            vehicleCount !== null &&
            vehicleCount > plan.carLimit && (
              <p className="mt-3 rounded-xl bg-amber-500/10 p-3 text-xs font-semibold text-amber-200">
                {plan.name} covers {plan.carLimit} car
                {plan.carLimit === 1 ? "" : "s"} — you have{" "}
                {vehicleCount} registered, so{" "}
                {vehicleCount - plan.carLimit} of your cars won&apos;t
                wash on this plan. Only your first {plan.carLimit}{" "}
                registered car{plan.carLimit === 1 ? " is" : "s are"}{" "}
                covered; upgrade for more cover.
              </p>
            )}
          <div className="mt-3 flex justify-between border-t border-[#20a957]/20 pt-3 font-bold">
            <span>Total due today</span>
            <span className="text-[#48d87c]">
              ₦{finalAmount.toLocaleString("en-NG")}
            </span>
          </div>
        </div>

        <div className="mt-4">
          {promo ? (
            <div className="flex items-center justify-between rounded-xl bg-[#20a957]/10 px-4 py-3">
              <p className="text-sm font-bold text-[#48d87c]">
                ✓ {promoInput.trim().toUpperCase()} — {promo.label}
              </p>
              <button
                onClick={() => {
                  setPromo(null);
                  setPromoInput("");
                  setPromoError(null);
                }}
                className="text-xs font-bold text-gray-400 hover:text-white"
              >
                Remove
              </button>
            </div>
          ) : (
            <>
              <div className="flex gap-2">
                <input
                  value={promoInput}
                  onChange={(e) => setPromoInput(e.target.value.toUpperCase())}
                  onKeyDown={(e) => e.key === "Enter" && applyPromo()}
                  placeholder="Promo code (optional)"
                  className="flex-1 rounded-xl border border-white/10 bg-[#111a14] px-4 py-3 text-sm uppercase placeholder:normal-case placeholder:text-gray-500"
                />
                <button
                  onClick={applyPromo}
                  disabled={promoChecking || !promoInput.trim()}
                  className="rounded-xl bg-white/10 px-5 text-sm font-bold disabled:opacity-40"
                >
                  {promoChecking ? "…" : "Apply"}
                </button>
              </div>
              {promoError && (
                <p className="mt-2 text-xs font-semibold text-red-400">{promoError}</p>
              )}
            </>
          )}
        </div>

        {error && (
          <p className="mt-4 rounded-xl bg-red-500/10 p-3 text-xs font-semibold text-red-400">
            {error}
          </p>
        )}

        {phase === "verifying" ? (
          <div className="mt-6 rounded-2xl bg-white/5 p-8 text-center">
            <div className="mx-auto h-12 w-12 animate-spin rounded-full border-4 border-white/10 border-t-[#20a957]" />
            <p className="mt-4 font-bold">Verifying your payment…</p>
            <p className="mt-1 text-sm text-gray-400">Please do not close this page.</p>
          </div>
        ) : (
          <>
            <button
              onClick={finalAmount <= 0 ? redeemFree : startPayment}
              disabled={phase === "opening"}
              className={`mt-6 w-full rounded-full py-3.5 text-base font-bold text-white transition-all duration-200 ${
                phase === "opening"
                  ? "cursor-wait bg-white/15"
                  : "bg-[#20a957] shadow-[0_10px_28px_rgb(32_169_87/0.4)] hover:bg-[#1a8a47] active:scale-[0.99]"
              }`}
            >
              {phase === "opening"
                ? "Opening secure payment…"
                : finalAmount <= 0
                  ? "Redeem — ₦0"
                  : `Pay ₦${finalAmount.toLocaleString("en-NG")}`}
            </button>
            <p className="mt-3 text-center text-xs text-gray-500">
              Secured by Paystack · Card, bank transfer &amp; USSD accepted
            </p>
          </>
        )}
      </div>
    </section>
  );
}
