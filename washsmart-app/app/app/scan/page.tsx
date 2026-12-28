"use client";

/* /app/scan — "My Wash QR": rotating time-boxed token (300s, matching
 * TOKEN_TTL_MS) drawn as a
 * real QR. The token is partner-agnostic — whichever partner scans it is
 * recorded at redemption time. An optional ?partner= only personalizes the
 * "present at …" line.
 */

import { Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import QRCode from "@/components/qrcode";
import {
  TOKEN_TTL_MS,
  getMyCarLimit,
  getPartnerPublic,
  getVehicles,
  getWashCredentials,
  getWashSummary,
  isIntegrityLocksActive,
} from "@/lib/db/store";
import type { Partner, Subscription } from "@/lib/db/types";

export default function ScanPage() {
  return (
    <Suspense
      fallback={
        <section className="mx-auto max-w-xl px-5 py-8">
          <p className="text-gray-400">Loading…</p>
        </section>
      }
    >
      <ScanInner />
    </Suspense>
  );
}

function ScanInner() {
  const search = useSearchParams();
  const partnerId = search.get("partner");
  const [partner, setPartner] = useState<Partner | null | undefined>(undefined);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  // Total across ALL live credits (paid pack + referral/gift) — the
  // primary pack alone can read 0 while bonus washes remain (P-M8).
  const [totalRemaining, setTotalRemaining] = useState(0);
  const [token, setToken] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [issuedAt, setIssuedAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [loading, setLoading] = useState(true);
  // Category pricing (migration_055): cars pending activation can't
  // be washed yet; if ALL cars are pending no QR is issued.
  const [pendingLabels, setPendingLabels] = useState<string[]>([]);
  const [allPending, setAllPending] = useState(false);
  // Integrity locks (migration_058): cars beyond the plan's car cap
  // can't be washed; if EVERY car is pending or over-cap, no QR.
  const [notCoveredLabels, setNotCoveredLabels] = useState<string[]>([]);
  const [allUnwashable, setAllUnwashable] = useState(false);

  const mint = useCallback(async () => {
    const creds = await getWashCredentials();
    setToken(creds?.token ?? null);
    setCode(creds?.code ?? null);
    setIssuedAt(Date.now());
    const summary = await getWashSummary();
    setSubscription(summary.primary);
    setTotalRemaining(summary.totalRemaining);
    const vs = await getVehicles().catch(() => []);
    setPendingLabels(
      vs.filter((v) => v.pendingActivation).map((v) => v.label)
    );
    setAllPending(
      vs.length > 0 && vs.every((v) => v.pendingActivation)
    );
    const locks = await isIntegrityLocksActive().catch(() => false);
    const primary = summary.primary;
    if (
      locks &&
      primary &&
      primary.planId !== "referral" &&
      primary.planId !== "gift"
    ) {
      const cap = await getMyCarLimit().catch(() => 4);
      const overCap = vs.slice(cap);
      setNotCoveredLabels(overCap.map((v) => v.label));
      setAllUnwashable(
        vs.length > 0 &&
          vs.every((v, i) => v.pendingActivation || i >= cap)
      );
    } else {
      setNotCoveredLabels([]);
      setAllUnwashable(false);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    (async () => {
      // Optional ?partner= only personalizes the "present at …" line.
      setPartner(partnerId ? ((await getPartnerPublic(partnerId)) ?? null) : null);
      mint();
    })();
  }, [partnerId, mint]);

  // Countdown ticker only — no network polling (m-1). The wash summary
  // refreshes on focus/visibility return below; token expiry re-mints.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const remainingMs = Math.max(0, TOKEN_TTL_MS - (now - issuedAt));
  const remainingSec = Math.ceil(remainingMs / 1000);

  useEffect(() => {
    if (token && remainingMs <= 0) mint();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remainingMs]);

  // Refresh subscription when the tab regains focus / visibility (partner
  // may have redeemed a wash while this screen was open or backgrounded).
  useEffect(() => {
    const refresh = async () => {
      const summary = await getWashSummary();
      setSubscription(summary.primary);
      setTotalRemaining(summary.totalRemaining);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const outOfWashes = totalRemaining <= 0;

  return (
    <section className="mx-auto max-w-xl px-5 py-8">
      <Link
        href="/app"
        className="mb-5 inline-block text-sm font-semibold text-[#48d87c] opacity-60"
      >
        ← Back
      </Link>

      <div className="rounded-3xl bg-[#063c28] p-8 text-center text-white">
        {loading ? (
          <>
            <div className="mx-auto h-12 w-12 animate-spin rounded-full border-4 border-white/20 border-t-white" />
            <p className="mt-5 font-bold">Preparing your wash QR…</p>
          </>
        ) : (allPending || allUnwashable) && !outOfWashes ? (
          <>
            <h1 className="text-2xl font-bold sm:text-3xl">
              {allPending
                ? "Car pending activation"
                : "Car not covered by your plan"}
            </h1>
            <p className="mt-3 text-white/70">
              {allPending
                ? "Your registered car is a larger category than your current plan covers, so it can't be washed yet. Activate it with a one-off top-up in your profile, or it activates free when you renew."
                : "Your plan covers fewer cars than you have registered, and none of your covered cars can be washed right now. Upgrade your plan or check your cars in your profile."}
            </p>
            <Link
              href="/app/profile"
              className="mt-8 block w-full rounded-full bg-[#2ed06a] py-3 transition-all duration-200 hover:bg-[#25b856] font-bold text-white"
            >
              Activate in Profile
            </Link>
          </>
        ) : outOfWashes ? (
          <>
            <h1 className="text-2xl font-bold sm:text-3xl">No washes left</h1>
            <p className="mt-3 text-white/70">
              {subscription
                ? `You've used all ${subscription.washesTotal} washes on your ${subscription.planName} Plan this month.`
                : "You have no wash credits right now."}
            </p>
            <Link
              href="/app/subscription"
              className="mt-8 block w-full rounded-full bg-[#2ed06a] py-3 transition-all duration-200 hover:bg-[#25b856] font-bold text-white"
            >
              View Plans
            </Link>
          </>
        ) : (
          <>
            {/* Stage the focus: heading and notes step back, the QR
                carries a soft green ring so the eye (and the
                attendant's camera) lands on it first. */}
            <p className="text-sm text-white/50">WASHSMART VERIFICATION</p>
            <h1 className="mt-2 text-2xl font-bold text-white/85 sm:text-3xl">My Wash QR</h1>

            <div className="mx-auto mt-6 w-fit rounded-2xl bg-white p-3 shadow-[0_0_0_6px_rgb(46_208_106/0.28),0_18px_40px_rgb(0_0_0/0.35)]">
              {token ? (
                <QRCode text={token} size={224} />
              ) : (
                <div className="flex h-56 w-56 items-center justify-center">
                  <p className="text-gray-500">Loading…</p>
                </div>
              )}
            </div>

            <div className="mx-auto mt-4 flex max-w-xs items-center justify-between rounded-full bg-[#111a14]/10 px-4 py-2 text-sm">
              <span className="text-white/70">Refreshes in</span>
              <span className="font-mono font-bold text-[#65e28e]">
                {Math.floor(remainingSec / 60)}:
                {String(remainingSec % 60).padStart(2, "0")}
              </span>
            </div>

            <p className="mt-4 text-sm text-white/55">
              {partner
                ? `Present this QR at ${partner.name}. The partner scans it to verify and deduct one wash.`
                : "Present this QR at any WashSMART partner. They scan it to verify and deduct one wash."}
            </p>
            <p className="mt-2 text-sm font-semibold text-[#65e28e]">
              {totalRemaining} {totalRemaining === 1 ? "wash" : "washes"}{" "}
              remaining
            </p>
            {notCoveredLabels.length > 0 && (
              <p className="mx-auto mt-3 max-w-xs rounded-2xl bg-[#111a14]/10 px-4 py-3 text-xs text-white/80">
                Note: {notCoveredLabels.join(", ")}{" "}
                {notCoveredLabels.length === 1 ? "is" : "are"} not
                covered by your plan (it covers fewer cars than you
                have registered) and can&apos;t be washed — upgrade
                your plan to cover{" "}
                {notCoveredLabels.length === 1 ? "it" : "them"}.
              </p>
            )}
            {pendingLabels.length > 0 && (
              <p className="mx-auto mt-3 max-w-xs rounded-2xl bg-[#111a14]/10 px-4 py-3 text-xs text-white/80">
                Note: {pendingLabels.join(", ")}{" "}
                {pendingLabels.length === 1 ? "is" : "are"} pending
                activation (larger category than your plan) and
                can&apos;t be washed yet — activate in your profile or
                at renewal.
              </p>
            )}

            {code && (
              <div className="mx-auto mt-5 max-w-xs rounded-2xl bg-[#111a14]/10 px-4 py-3">
                <p className="text-xs text-white/70">
                  Partner&rsquo;s camera not working? Give them this code
                  instead:
                </p>
                <p className="mt-1 font-mono text-2xl font-bold sm:text-3xl tracking-[0.2em] sm:tracking-[0.35em]">
                  {code.slice(0, 3)} {code.slice(3)}
                </p>
              </div>
            )}

          </>
        )}
      </div>
    </section>
  );
}
