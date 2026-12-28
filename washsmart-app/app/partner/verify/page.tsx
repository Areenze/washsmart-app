"use client";

/* /partner/verify?token=… — verification checklist, then [APPROVE WASH].
 * Checks: QR valid → subscription active → washes remaining → not used.
 * Approval decrements the subscriber's washes and records the transaction.
 */

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  currentPartnerSessionContext,
  currentUserId,
  getWashExtrasStatus,
  getWashExtrasStatusByCode,
  inspectCode,
  inspectToken,
  redeemExtrasSession,
  redeemWash,
  redeemWashByCode,
  staffMyWashesToday,
  type PartnerStats,
  type SubscriberVehicle,
  type WashExtrasStatus,
  partnerStats,
} from "@/lib/db/store";
import { VEHICLE_CLASS_LABEL } from "@/lib/vehicle-class";
import { notifySoon } from "@/lib/db/notifications";
import type { RedeemFailure, Subscription, WashTransaction } from "@/lib/db/types";

const FAILURE_COPY: Record<RedeemFailure, string> = {
  "bad-token": "This QR code isn't a valid WashSMART token.",
  "expired-token": "This QR code has expired. Ask the subscriber to refresh it.",
  "unknown-subscription": "No subscription matches this QR code.",
  "inactive-subscription": "This subscription is no longer active.",
  "no-washes-left": "The subscriber has used all their washes this month.",
  "already-used": "This was already used. Ask the subscriber to refresh and show a fresh one.",
  "bad-code": "That code isn't a valid WashSMART code. Check the digits on the subscriber's screen and try again.",
  "code-locked": "Too many wrong codes were entered, so manual code entry is paused for 15 minutes. QR scanning still works.",
  "vehicle-required": "Select the car being washed first — the payout rate depends on it.",
  "vehicle-pending":
    "That car is a larger category than the subscriber's plan covers. It can't be washed on this plan yet — the subscriber needs a category top-up or renewal first. Nothing is charged at the bay.",
  "vehicle-not-covered":
    "That car isn't covered by the subscriber's plan — their plan covers fewer cars than they have registered, and only the first cars registered are covered. They need to upgrade in the app. Nothing is charged at the bay.",
};

type Phase = "checking" | "checklist" | "approving" | "approved" | "rejected" | "load-error";

export default function VerifyPage() {
  return (
    <Suspense
      fallback={
        <section className="py-8">
          <p className="text-gray-400">Loading…</p>
        </section>
      }
    >
      <VerifyInner />
    </Suspense>
  );
}

function VerifyInner() {
  const search = useSearchParams();
  const token = search.get("token") ?? "";
  // Camera-free path: /partner/verify?code=123456 (migration_039).
  const code = (search.get("code") ?? "").replace(/\D/g, "");
  const viaCode = !token && code.length === 6;
  const [phase, setPhase] = useState<Phase>("checking");
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [failure, setFailure] = useState<RedeemFailure | null>(null);
  const [tx, setTx] = useState<WashTransaction | null>(null);
  const [washesLeft, setWashesLeft] = useState(0);
  const [stats, setStats] = useState<PartnerStats | null>(null);
  const [extras, setExtras] = useState<WashExtrasStatus | null>(null);
  const [includeExtras, setIncludeExtras] = useState(false);
  const [extrasNote, setExtrasNote] = useState<string | null>(null);
  // Vehicle-class settlement (migration_047): which of the
  // subscriber's registered cars is in the bay sets the payout rate.
  const [vehicles, setVehicles] = useState<SubscriberVehicle[]>([]);
  const [selectedVehicleId, setSelectedVehicleId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [approveError, setApproveError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    window.setTimeout(async () => {
     try {
      if (!token && !viaCode) {
        // Landed here with no usable credential — reject without an RPC
        // call (a blank code lookup would count as a failed attempt).
        setFailure(token ? "bad-token" : "bad-code");
        setPhase("rejected");
        return;
      }
      const check = token
        ? await inspectToken(token)
        : await inspectCode(code);
      if (cancelled) return;
      if (check.ok) {
        setSubscription(check.subscription);
        setVehicles(check.vehicles);
        // One washable car needs no choice; several must be picked.
        // Pending-activation cars (larger category than the plan,
        // migration_055) can never be selected.
        const washable = check.vehicles.filter(
          (v) => !v.pendingActivation && v.covered !== false
        );
        setSelectedVehicleId(washable.length === 1 ? washable[0].id : null);
        // Best-effort: does this subscriber have a Premium Plus extras
        // session available? Null (e.g. before migration_038) just
        // hides the option.
        setExtras(
          await (token
            ? getWashExtrasStatus(token)
            : getWashExtrasStatusByCode(code)
          ).catch(() => null)
        );
        setPhase("checklist");
      } else {
        setFailure(check.failure);
        setPhase("rejected");
      }
     } catch {
      // m-18: a thrown load must not sit on the checklist/spinner.
      if (!cancelled) {
        setLoadError(
          "We couldn't verify this wash right now. Check your connection and try again."
        );
        setPhase("load-error");
      }
     }
    }, 900);
    return () => {
      cancelled = true;
    };
  }, [token, code, viaCode, reloadKey]);

  const approve = async () => {
    setApproveError(null);
    const ctx = await currentPartnerSessionContext().catch(() => null);
    if (!ctx) {
      // m-18: was a silent return that left the checklist dead.
      setApproveError(
        "Your partner session couldn't be confirmed. Sign in again, then re-scan the customer's code."
      );
      return;
    }
    const partner = ctx.partner;
    const isAttendant = ctx.role === "attendant";
    setPhase("approving");
    window.setTimeout(async () => {
     try {
      const res = token
        ? await redeemWash(token, partner.id, selectedVehicleId)
        : await redeemWashByCode(code, partner.id, selectedVehicleId);
      if (res.ok) {
        let finalTx = res.transaction;
        if (includeExtras && extras?.extrasAvailable) {
          try {
            await redeemExtrasSession(res.transaction.id);
            finalTx = { ...finalTx, type: "Premium Plus Wash + Extras" };
            setExtrasNote(
              "Extras session included: engine wash, interior wipe, tyre shine & vacuuming."
            );
          } catch (e) {
            setExtrasNote(
              `Wash recorded. Extras session could not be added: ${
                e instanceof Error ? e.message : "unknown error"
              }`
            );
          }
        }
        setTx(finalTx);
        setWashesLeft(res.washesRemaining);
        // "Your washes today": owners count the shop's washes;
        // attendants count only their own (migration_042 — the shop
        // totals are money-adjacent and not theirs to see).
        if (isAttendant) {
          const mine = await staffMyWashesToday().catch(() => []);
          setStats({
            todayWashes: mine.length,
            monthWashes: 0,
            totalWashes: 0,
            todayEarnings: 0,
            monthEarnings: 0,
            totalEarnings: 0,
            subscribersServed: 0,
          });
        } else {
          setStats(await partnerStats(partner.id).catch(() => null));
        }
        setPhase("approved");
        // The partner notification links to the full history, which is
        // owner-only — attendants don't trigger it (the subscriber's
        // own notification already fired inside the redeem call).
        const uid = isAttendant
          ? null
          : await currentUserId().catch(() => null);
        if (uid) {
          notifySoon(
            uid,
            "wash_redeemed",
            "Wash confirmed ✓",
            `1 wash redeemed at ${partner.name}. ${res.washesRemaining} credit${res.washesRemaining === 1 ? "" : "s"} left on the subscriber's plan.`,
            "/partner/history",
            "partner"
          );
        }
      } else {
        setFailure(res.reason);
        setPhase("rejected");
      }
     } catch {
      // m-18: never spin on "Recording wash…" after a thrown redeem.
      // The token is single-use, so if the wash did record, a retry
      // will say it was already used rather than double-counting.
      setApproveError(
        "Something went wrong recording this wash. Check your connection and tap Approve Wash again — if it already recorded, you'll be told the code was used."
      );
      setPhase("checklist");
     }
    }, 1000);
  };

  return (
    <section className="mx-auto max-w-xl py-8">
      <Link
        href="/partner/scan"
        className="mb-5 inline-block text-sm font-semibold text-[#ffffff]"
      >
        ← Back to Scanner
      </Link>

      {phase === "checking" && (
        <div className="rounded-3xl bg-[#151515] p-12 text-center shadow-sm">
          <div className="mx-auto h-12 w-12 animate-spin rounded-full border-4 border-white/10 border-t-[#ffffff]" />
          <p className="mt-5 font-bold">
            {viaCode ? "Verifying code…" : "Verifying QR code…"}
          </p>
        </div>
      )}

      {phase === "load-error" && (
        <div className="rounded-3xl bg-[#151515] p-8 text-center shadow-sm">
          <h1 className="text-2xl font-bold">Couldn&rsquo;t Verify</h1>
          <p className="mx-auto mt-3 max-w-sm text-sm text-gray-400">
            {loadError}
          </p>
          <button
            onClick={() => {
              setLoadError(null);
              setPhase("checking");
              setReloadKey((k) => k + 1);
            }}
            className="mt-6 rounded-full bg-[#f5f5f5] px-6 py-3 font-bold text-[#0a0a0a]"
          >
            Try again
          </button>
        </div>
      )}

      {phase === "checklist" && subscription && (
        <div className="rounded-3xl bg-[#151515] p-5 shadow-sm sm:p-8">
          <h1 className="text-2xl font-bold">Verification Checklist</h1>
          <div className="mt-5 space-y-3">
            {[
              viaCode ? "Code is valid" : "QR code is valid",
              "Subscription is active",
              `Washes remaining (${subscription.washesRemaining} of ${subscription.washesTotal})`,
              viaCode ? "Code not already used" : "QR not already used",
            ].map((label) => (
              <div
                key={label}
                className="flex items-center gap-3 rounded-xl bg-[#ffffff]/10 px-4 py-3"
              >
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[#ffffff] font-bold text-[#0a0a0a]">
                  ✓
                </span>
                <span className="text-sm font-semibold">{label}</span>
              </div>
            ))}
          </div>

          <div className="mt-6 rounded-2xl bg-[#0a0a0a] p-5">
            <div className="flex items-center justify-between gap-3 py-1 text-sm">
              <span className="shrink-0 text-gray-400">Plan</span>
              <span className="min-w-0 text-right font-bold [overflow-wrap:anywhere]">
                {subscription.planName} · {subscription.washesTotal} washes / 30 days
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 py-1 text-sm">
              <span className="shrink-0 text-gray-400">Subscriber</span>
              <span className="min-w-0 text-right font-bold [overflow-wrap:anywhere]">
                {subscription.subscriberName || subscription.email || "Subscriber"}
              </span>
            </div>
          </div>

          {vehicles.length > 0 && (
            <div className="mt-6">
              <p className="text-sm font-bold">
                {vehicles.length > 1
                  ? "Which car is being washed?"
                  : "Car being washed"}
              </p>
              <div className="mt-2 space-y-2">
                {vehicles.map((v) => {
                  const selected = selectedVehicleId === v.id;
                  const pending = !!v.pendingActivation;
                  const notCovered = v.covered === false;
                  const blocked = pending || notCovered;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      disabled={blocked || vehicles.length === 1}
                      onClick={() => setSelectedVehicleId(v.id)}
                      className={`flex w-full items-center justify-between gap-3 rounded-2xl border p-4 text-left transition-colors ${
                        selected
                          ? "border-[#2ed06a] bg-[#2ed06a]/10"
                          : "border-white/10 bg-[#0a0a0a]"
                      } ${blocked ? "opacity-50" : ""}`}
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-bold">
                          {v.label}
                          {v.plate ? ` · ${v.plate}` : ""}
                        </span>
                        <span className="mt-0.5 block text-xs text-gray-400">
                          {VEHICLE_CLASS_LABEL[v.bodyClass]}
                          {pending
                            ? " · Pending activation — not covered by this plan yet"
                            : notCovered
                              ? " · Not covered — plan covers fewer cars"
                              : ""}
                        </span>
                      </span>
                      <span
                        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs font-bold ${
                          selected
                            ? "border-[#2ed06a] bg-[#2ed06a] text-[#0a0a0a]"
                            : "border-white/25 text-transparent"
                        }`}
                      >
                        ✓
                      </span>
                    </button>
                  );
                })}
              </div>
              {vehicles.length > 1 && !selectedVehicleId && (
                <p className="mt-2 text-xs text-gray-400">
                  Tap the car in the bay — your payout rate follows its
                  category.
                </p>
              )}
              {vehicles.length > 0 &&
                vehicles.every(
                  (v) => v.pendingActivation || v.covered === false
                ) && (
                  <p className="mt-2 text-xs font-semibold text-amber-200">
                    None of this subscriber&apos;s cars can be washed on
                    their current plan — they need a category top-up,
                    renewal or plan upgrade in the app first. Nothing
                    is charged at the bay.
                  </p>
                )}
            </div>
          )}

          {extras?.extrasAvailable && (
            <button
              onClick={() => setIncludeExtras((v) => !v)}
              className={`mt-6 flex w-full items-center gap-3 rounded-2xl border p-5 text-left transition-colors ${
                includeExtras
                  ? "border-[#2ed06a] bg-[#2ed06a]/10"
                  : "border-white/10 bg-[#0a0a0a]"
              }`}
            >
              <span
                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md border font-bold ${
                  includeExtras
                    ? "border-[#2ed06a] bg-[#2ed06a] text-[#0a0a0a]"
                    : "border-white/25 text-transparent"
                }`}
              >
                ✓
              </span>
              <span>
                <span className="block text-sm font-bold">
                  ⭐ Include Premium Plus extras session
                </span>
                <span className="mt-0.5 block text-xs text-gray-400">
                  Engine wash, interior wipe, tyre shine &amp; vacuuming — the
                  subscriber&rsquo;s one session for this cycle. Ask them
                  before ticking.
                </span>
              </span>
            </button>
          )}
          {extras && !extras.extrasAvailable && extras.planId === "premium_plus" && (
            <p className="mt-6 rounded-2xl bg-[#0a0a0a] p-4 text-xs text-gray-400">
              Premium Plus extras session already used this cycle — this wash
              is a standard wash.
            </p>
          )}

          {approveError && (
            <p className="mt-4 rounded-xl bg-red-500/10 p-3 text-sm font-semibold text-red-300">
              {approveError}
            </p>
          )}
          <div className="mt-6 flex gap-3">
            <Link
              href="/partner/scan"
              className="flex-1 rounded-full border border-white/10 py-3 transition-all duration-200 hover:border-white/25 text-center font-bold text-gray-400"
            >
              Cancel
            </Link>
            <button
              onClick={approve}
              disabled={
                (vehicles.length > 1 && !selectedVehicleId) ||
                (vehicles.length > 0 &&
                  vehicles.every(
                    (v) => v.pendingActivation || v.covered === false
                  ))
              }
              className="flex-1 rounded-full bg-[#ffffff] py-3 transition-all duration-200 hover:bg-[#d9d9d9] font-bold text-[#0a0a0a] disabled:cursor-not-allowed disabled:opacity-40"
            >
              Approve Wash
            </button>
          </div>
        </div>
      )}

      {phase === "approving" && (
        <div className="rounded-3xl bg-[#151515] p-12 text-center shadow-sm">
          <div className="mx-auto h-12 w-12 animate-spin rounded-full border-4 border-white/10 border-t-[#ffffff]" />
          <p className="mt-5 font-bold">Recording wash…</p>
        </div>
      )}

      {phase === "approved" && tx && (
        <div className="rounded-3xl bg-[#101010] p-8 text-center text-white">
          {/* Pulse-to-confirm: drawn check + one pulse ring so the
              approval registers at a glance (CSS in globals.css,
              disabled under prefers-reduced-motion). */}
          <div
            className="ws-check-badge mx-auto flex h-20 w-20 items-center justify-center rounded-full bg-[#2ed06a]"
            role="img"
            aria-label="Wash approved"
          >
            <svg
              aria-hidden
              className="h-10 w-10"
              viewBox="0 0 48 48"
              fill="none"
              stroke="#0a0a0a"
              strokeWidth={6}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path className="ws-check-path" d="M10 25 L20 35 L38 14" />
            </svg>
          </div>
          <h1 className="mt-5 text-3xl font-bold">Wash Approved</h1>
          <p className="mt-3 text-white/70">
            {/* Attendants can't re-read the transaction row (owner-only
                data), so their tx carries the generic fallback name —
                prefer the name the inspect step already verified. */}
            {tx.subscriberName && tx.subscriberName !== "Subscriber"
              ? tx.subscriberName
              : (subscription?.subscriberName ?? tx.subscriberName)}{" "}
            · {tx.type}
          </p>
          {tx.vehicleClass && (
            <p className="mt-1 text-sm text-white/60">
              {VEHICLE_CLASS_LABEL[tx.vehicleClass]} wash
              {tx.payout > 0
                ? ` · ₦${tx.payout.toLocaleString("en-NG")} earned`
                : ""}
            </p>
          )}
          {extrasNote && (
            <p className="mx-auto mt-3 max-w-sm text-sm text-[#65e28e]">
              {extrasNote}
            </p>
          )}
          <div className="mx-auto mt-6 grid max-w-sm grid-cols-2 gap-3">
            <div className="rounded-2xl bg-[#151515]/10 p-4">
              <p className="text-xs text-white/60">Subscriber washes left</p>
              <p className="mt-1 text-2xl font-bold text-[#65e28e]">{washesLeft}</p>
            </div>
            <div className="rounded-2xl bg-[#151515]/10 p-4">
              <p className="text-xs text-white/60">Your washes today</p>
              <p className="mt-1 text-2xl font-bold">{stats?.todayWashes ?? "—"}</p>
            </div>
          </div>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <Link
              href="/partner/scan"
              className="flex-1 rounded-full bg-[#f5f5f5] py-3 transition-all duration-200 hover:bg-[#d9d9d9] text-center font-bold text-[#0a0a0a]"
            >
              Scan Next Customer
            </Link>
            <Link
              href="/partner/dashboard"
              className="flex-1 rounded-xl border border-white/40 py-3 text-center font-bold"
            >
              Dashboard
            </Link>
          </div>
        </div>
      )}

      {phase === "rejected" && failure && (
        <div className="rounded-3xl bg-[#151515] p-8 text-center shadow-sm">
          <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-full bg-red-500/15 text-4xl">
            ✕
          </div>
          <h1 className="mt-5 text-2xl font-bold">Cannot Approve Wash</h1>
          <p className="mx-auto mt-3 max-w-sm text-sm text-gray-400">
            {FAILURE_COPY[failure]}
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <Link
              href="/partner/scan"
              className="flex-1 rounded-full bg-[#ffffff] py-3 transition-all duration-200 hover:bg-[#d9d9d9] text-center font-bold text-[#0a0a0a]"
            >
              Scan Again
            </Link>
            <Link
              href="/partner/dashboard"
              className="flex-1 rounded-full border border-white/10 py-3 transition-all duration-200 hover:border-white/25 text-center font-bold text-gray-400"
            >
              Dashboard
            </Link>
          </div>
        </div>
      )}
    </section>
  );
}
