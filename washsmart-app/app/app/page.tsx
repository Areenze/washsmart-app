"use client";

/* /app — subscriber home dashboard. */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import InstallPrompt from "@/components/install-prompt";
import ReferralCard from "@/components/referral-card";
import GiftWashCard from "@/components/gift-wash-card";
import QRCode from "@/components/qrcode";
import { PartnersSection } from "@/components/partners-section";
import { SubscriptionSection } from "@/components/subscription-section";
import { EmptyState, IconChip, Reveal, SectionTitle } from "@/components/ui";
import {
  TOKEN_TTL_MS,
  clearVerifyPending,
  creditDaysLeft,
  fmtDate,
  getWashCredentials,
  getVerifyPending,
  getWashSummary,
  getProfile,
  listApprovedPartners,
  listWashHistory,
} from "@/lib/db/store";
import type { WashSummary } from "@/lib/db/store";
import type {
  Partner,
  Profile,
  Subscription,
  WashTransaction,
} from "@/lib/db/types";
import { getSupabase } from "@/lib/db/supabase";

function greeting(): string {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 17) return "Good afternoon";
  return "Good evening";
}

export default function UserHome() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [summary, setSummary] = useState<WashSummary | null>(null);
  // True once the first data load has finished (success or failure) — so a
  // slow/failed fetch never flashes a wrong "no washes" empty state.
  const [loaded, setLoaded] = useState(false);
  const [partners, setPartners] = useState<Partner[]>([]);
  const [history, setHistory] = useState<WashTransaction[]>([]);
  const [verifyEmail, setVerifyEmail] = useState<string | null>(null);
  // Phone verification nudge: dismissible, reappears next session until done.
  const [showPhoneNudge, setShowPhoneNudge] = useState(false);
  // Greeting is time-of-day based: render a stable value for SSR/hydration,
  // then swap to the real greeting after mount so server and client agree.
  const [greet, setGreet] = useState("Welcome");

  // Dashboard wash QR: minted right here, so the subscriber never needs a
  // separate Scan tab. The token is partner-agnostic — whichever partner
  // scans it is recorded at redemption time.
  const [qrToken, setQrToken] = useState<string | null>(null);
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [qrIssuedAt, setQrIssuedAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const mintQr = useCallback(async () => {
    const creds = await getWashCredentials();
    setQrToken(creds?.token ?? null);
    setQrCode(creds?.code ?? null);
    setQrIssuedAt(Date.now());
    setNow(Date.now());
  }, []);

  useEffect(() => {
    setGreet(greeting());
    // Deep links like /app#partners (from tab nav on other pages): make
    // sure the browser lands on the right section even if Next skips it.
    try {
      const hash = window.location.hash.slice(1);
      if (hash) {
        const el = document.getElementById(hash);
        if (el) window.setTimeout(() => el.scrollIntoView(), 100);
      }
    } catch {
      /* ignore */
    }
    (async () => {
      // Start the QR mint NOW, in parallel with the data loads below —
      // it resolves the session and subscription itself, and gating it
      // on the profile made the QR the last thing to appear (~5s on a
      // slow connection: profile + summary + partners + history first,
      // then two more round trips to mint).
      void mintQr();
      try {
        const p = await getProfile();
        setProfile(p);
        // A verification link was sent but not yet clicked: remind, don't trap.
        if (p) {
          // m-8: only clear the pending-verification reminder once the
          // email is actually confirmed (email_confirmed_at on the auth
          // user, same source Profile reads). An auto-continued,
          // never-verified subscriber keeps the reminder below.
          let emailConfirmed = false;
          try {
            const { data } = await getSupabase().auth.getUser();
            emailConfirmed = !!data.user?.email_confirmed_at;
          } catch {
            /* unknown — keep the reminder rather than clearing it */
          }
          if (emailConfirmed) {
            clearVerifyPending();
          } else {
            setVerifyEmail(getVerifyPending() ?? p.email ?? null);
          }
          // Nudge phone verification until done (dismissible per session).
          if (!p.phone_verified && !sessionStorage.getItem("phoneNudgeDismissed")) {
            setShowPhoneNudge(true);
          }
        } else {
          setVerifyEmail(getVerifyPending());
        }
        setSummary(await getWashSummary());
        setPartners(await listApprovedPartners());
        setHistory(await listWashHistory());
      } finally {
        setLoaded(true);
      }
    })();
  }, [mintQr]);

  // The mint starts on mount (above, in parallel with the data loads).
  // This effect is the safety net: if that first mint raced the session
  // restore and came back empty, retry once the profile confirms the
  // sign-in; if there is no profile after loading, clear the QR.
  useEffect(() => {
    if (!profile) {
      if (loaded) {
        setQrToken(null);
        setQrCode(null);
      }
      return;
    }
    if (!qrToken) mintQr();
  }, [profile, loaded, qrToken, mintQr]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const qrRemainingMs = Math.max(0, TOKEN_TTL_MS - (now - qrIssuedAt));
  const qrRemainingSec = Math.ceil(qrRemainingMs / 1000);

  useEffect(() => {
    if (qrToken && qrRemainingMs <= 0) mintQr();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qrRemainingMs]);

  const subscription: Subscription | null = summary?.primary ?? null;
  const totalWashes = summary?.totalRemaining ?? 0;
  const bonusWashes = summary?.bonusRemaining ?? 0;
  const outOfWashes = totalWashes <= 0;
  const firstName = profile?.name?.trim().split(" ")[0] || "";

  // Lazy "subscription expiring" nudge: once per pack, when ≤3 days remain.
  useEffect(() => {
    if (!profile || !subscription) return;
    const msLeft = new Date(subscription.expiresAt).getTime() - Date.now();
    if (msLeft < 0 || msLeft > 3 * 864e5) return;
    (async () => {
      const { listNotifications, notify } = await import(
        "@/lib/db/notifications"
      );
      const { currentUserId } = await import("@/lib/db/store");
      const uid = await currentUserId().catch(() => null);
      if (!uid) return;
      const recent = await listNotifications(uid, 30).catch(() => []);
      const already = recent.some(
        (n) =>
          n.kind === "subscription_expiring" &&
          Date.now() - new Date(n.createdAt).getTime() < 3 * 864e5
      );
      if (!already) {
        const days = Math.max(1, Math.ceil(msLeft / 864e5));
        await notify(
          uid,
          "subscription_expiring",
          "Your subscription expires soon",
          `Your ${subscription.planName} pack expires in ${days} day${days === 1 ? "" : "s"}. Renew before it expires and your unused washes roll over into your new pack.`,
          "/app/subscription"
        ).catch(() => {});
      }
    })();
  }, [profile, subscription]);

  return (
    <section className="mx-auto max-w-7xl px-5 py-8">
      {/* Dedicated top anchor for the Home tab + scroll-spy. (The section
          itself used to carry id="home", but it wraps the whole page.) */}
      <span id="home" className="block scroll-mt-28" aria-hidden />
      <p className="text-lg text-gray-300">
        {greet} 👋
        {firstName ? (
          <>
            , <span className="font-bold text-[#e9f2ec]">{firstName}</span>
          </>
        ) : null}
      </p>

      {verifyEmail && (
        <div className="mt-4 flex items-start justify-between gap-3 rounded-2xl border border-[#20a957]/40 bg-[#0e2a1c] p-4">
          <p className="text-sm text-gray-300">
            ✉️{" "}
            <span className="font-bold text-[#e9f2ec]">
              Verification link sent to {verifyEmail}.
            </span>
            <br />
            Click the link in your inbox to verify your email address.
          </p>
          <button
            onClick={() => {
              clearVerifyPending();
              setVerifyEmail(null);
            }}
            aria-label="Dismiss"
            className="text-xl leading-none text-gray-500"
          >
            ×
          </button>
        </div>
      )}

      <div className="mt-4">
        <InstallPrompt />
      </div>

      {showPhoneNudge && profile && !profile.phone_verified && (
        <div className="mt-4 flex items-start justify-between gap-3 rounded-2xl border border-[#f5b942]/40 bg-[#2a2110] p-4">
          <p className="text-sm text-gray-300">
            📱{" "}
            <span className="font-bold text-[#e9f2ec]">
              Verify your phone number.
            </span>
            <br />
            We&apos;ll send a 6-digit code by SMS to confirm it&apos;s yours.
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <Link
              href="/app/verify-phone?next=/app"
              className="rounded-full bg-[#f5b942] px-4 py-1.5 text-xs font-bold text-black"
            >
              Verify
            </Link>
            <button
              onClick={() => {
                sessionStorage.setItem("phoneNudgeDismissed", "1");
                setShowPhoneNudge(false);
              }}
              aria-label="Dismiss"
              className="text-xl leading-none text-gray-500"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {/* My Wash QR — lives on the dashboard now (was the Scan tab). */}
      <Reveal className="mt-6">
        <section
          id="wash-qr"
          aria-label="My Wash QR"
          className="scroll-mt-24 overflow-hidden rounded-3xl border border-white/5 bg-[#063c28] p-5 text-white shadow-[0_0_32px_5px_rgb(0_0_0/0.28)] sm:p-6 md:p-8"
        >
          <div>
            <div>
              <p className="text-sm font-semibold tracking-wide text-[#65e28e]">
                WASHSMART VERIFICATION
              </p>
              <h2 className="mt-1 text-2xl font-bold">My Wash QR</h2>
            </div>
          </div>

          {!loaded ? (
            <div className="mt-6 flex items-center justify-center gap-3 rounded-2xl bg-white/5 p-8">
              <div className="h-6 w-6 animate-spin rounded-full border-2 border-white/20 border-t-white" />
              <p className="text-sm text-white/70">Loading your washes…</p>
            </div>
          ) : !profile ? (
            <div className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-white/5 p-5">
              <p className="text-sm text-white/75">
                Log in to generate your wash QR.
              </p>
              <Link
                href="/app/login"
                className="rounded-full bg-[#20a957] px-6 py-2.5 text-sm font-bold text-white transition-all duration-200 hover:bg-[#1a8a47]"
              >
                Log in →
              </Link>
            </div>
          ) : outOfWashes ? (
            <div className="mt-6 text-center">
              <p className="text-xl font-bold">No washes left</p>
              <p className="mt-2 text-sm text-white/70">
                Top up to keep washing smarter.
              </p>
              <Link
                href="#subscription"
                className="mt-4 inline-block rounded-full bg-[#2ed06a] px-8 py-3 font-bold text-white transition-all duration-200 hover:bg-[#25b856]"
              >
                View Plans
              </Link>
            </div>
          ) : (
            <div className="mt-6 flex flex-col items-center gap-6 md:flex-row md:gap-10">
              <div className="rounded-2xl bg-white p-3 shadow-xl">
                {qrToken ? (
                  <QRCode text={qrToken} size={200} />
                ) : (
                  <div className="flex h-[200px] w-[200px] items-center justify-center">
                    <p className="text-sm text-gray-500">Loading…</p>
                  </div>
                )}
              </div>
              <div className="text-center md:text-left">
                <div className="mt-4 inline-flex items-center gap-3 rounded-full bg-[#111a14]/40 px-4 py-2 text-sm">
                  <span className="text-white/70">Refreshes in</span>
                  <span className="font-mono font-bold text-[#65e28e]">
                    {Math.floor(qrRemainingSec / 60)}:
                    {String(qrRemainingSec % 60).padStart(2, "0")}
                  </span>
                </div>
                <p className="mt-4 text-sm text-white/70">
                  Present this QR at any WashSMART partner. They scan it to
                  verify and deduct one wash.
                </p>
                <p className="mt-2 text-sm font-semibold text-[#65e28e]">
                  {totalWashes} {totalWashes === 1 ? "wash" : "washes"} remaining
                </p>
                {qrCode && (
                  <div className="mt-5 rounded-2xl bg-[#111a14]/40 px-4 py-3">
                    <p className="text-xs text-white/70">
                      Partner&rsquo;s camera not working? Give them this code
                      instead:
                    </p>
                    <p className="mt-1 font-mono text-2xl font-bold sm:text-3xl tracking-[0.2em] sm:tracking-[0.35em] text-white">
                      {qrCode.slice(0, 3)} {qrCode.slice(3)}
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      </Reveal>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1.5fr_1fr] [&>*]:min-w-0">
        <Reveal>
        <div className="overflow-hidden rounded-3xl border border-white/5 bg-[#063c28] p-6 text-white shadow-[0_0_32px_5px_rgb(0_0_0/0.28)] sm:p-8">
          <p className="mb-3 text-sm font-semibold text-[#65e28e]">
            WASHSMART SUBSCRIBER
          </p>
          <h1 className="text-4xl font-bold leading-tight md:text-5xl">
            Your car deserves a
            <span className="text-gradient-brand"> smarter</span> way to stay clean.
          </h1>
          <p className="mt-5 max-w-lg text-white/75">
            {subscription
              ? `Your ${subscription.planName} subscription is active — ${totalWashes} wash${totalWashes === 1 ? "" : "es"} left.`
              : "Subscribe to WashSMART and access a growing network of approved car-wash partners."}
          </p>
          <div className="mt-7 flex flex-wrap gap-3">
            {subscription ? (
              <Link
                href="#wash-qr"
                className="rounded-full bg-[#20a957] px-6 py-3 font-semibold tracking-wide text-white shadow-lg shadow-[#20a957]/20 transition-all duration-200 hover:bg-[#1a8a47] active:scale-[0.98]"
              >
                Get My Wash QR
              </Link>
            ) : (
              <Link
                href="/app/signup"
                className="rounded-full bg-[#20a957] px-6 py-3 font-semibold tracking-wide text-white shadow-lg shadow-[#20a957]/20 transition-all duration-200 hover:bg-[#1a8a47] active:scale-[0.98]"
              >
                Subscribe Now
              </Link>
            )}
            <Link
              href="#partners"
              className="rounded-full border border-white/40 px-6 py-3 font-semibold tracking-wide transition-all duration-200 hover:border-white/70 hover:bg-white/5 active:scale-[0.98]"
            >
              Find a Partner
            </Link>
          </div>
          {!profile && (
            <p className="mt-4 text-sm text-white/70">
              Already a subscriber?{" "}
              <Link href="/app/login" className="font-bold text-white underline">
                Log in →
              </Link>
            </p>
          )}
        </div>
        </Reveal>

        <Reveal delay={150}>
        <div className="space-y-6">
        <div className="rounded-3xl border border-white/5 bg-[#111a14] p-6 shadow-[0_0_32px_5px_rgb(0_0_0/0.28)]">
          {!loaded ? (
            <div className="flex items-center justify-center gap-3 py-10">
              <div className="h-6 w-6 animate-spin rounded-full border-2 border-white/20 border-t-white" />
              <p className="text-sm text-gray-400">Loading subscription…</p>
            </div>
          ) : subscription ? (
            <>
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm text-gray-400">Active Subscription</p>
                  <h2 className="mt-1 text-2xl font-bold">
                    {subscription.planName} Plan
                  </h2>
                </div>
                <div className="rounded-full bg-[#20a957]/15 px-3 py-1 text-xs font-bold text-green-400">
                  ACTIVE
                </div>
              </div>
              <div className="mt-6 rounded-2xl bg-[#20a957]/10 p-5">
                <p className="text-sm text-gray-400">Washes remaining</p>
                <div className="mt-1 text-4xl font-bold text-[#48d87c]">
                  {totalWashes}
                  <span className="text-base font-normal text-gray-400">
                    {" "}
                    of {subscription.washesTotal}
                  </span>
                </div>
                {bonusWashes > 0 && (
                  <p className="mt-1 text-xs font-semibold text-[#48d87c]">
                    🎁 Includes {bonusWashes} free bonus wash
                    {bonusWashes === 1 ? "" : "es"}
                  </p>
                )}
                <p className="mt-1 text-xs text-gray-400">
                  Expires {fmtDate(subscription.expiresAt)} ·{" "}
                  {creditDaysLeft(subscription.expiresAt)} days left
                </p>
              </div>
              <Link
                href="#wash-qr"
                className={`mt-5 block w-full rounded-full py-3 transition-all duration-200 text-center font-bold text-white ${
                  outOfWashes
                    ? "pointer-events-none bg-white/15"
                    : "bg-[#20a957] hover:bg-[#1a8a47]"
                }`}
              >
                {outOfWashes ? "No Washes Left" : "Scan & Wash"}
              </Link>
              {outOfWashes && (
                <Link
                  href="#subscription"
                  className="mt-3 block w-full rounded-full border border-[#20a957] py-3 transition-all duration-200 hover:bg-[#20a957]/10 text-center text-sm font-bold text-[#48d87c]"
                >
                  Renew Subscription
                </Link>
              )}
            </>
          ) : (
            <div className="flex h-full flex-col justify-center text-center">
              <div className="flex justify-center"><IconChip icon="🧽" /></div>
              <h2 className="mt-3 text-xl font-bold">No active subscription</h2>
              <p className="mt-2 text-sm text-gray-400">
                Choose a plan to start washing smarter today.
              </p>
              <Link
                href="#subscription"
                className="mt-5 block w-full rounded-full bg-[#20a957] py-3 transition-all duration-200 hover:bg-[#1a8a47] text-center font-bold text-white"
              >
                View Plans
              </Link>
            </div>
          )}
        </div>
        {profile && <ReferralCard highlight={outOfWashes} />}
        {profile && <GiftWashCard />}
        </div>
        </Reveal>
      </div>

      {/* Full partner finder + plans live below as continuous scroll. */}

      <section id="partners" className="mt-16 scroll-mt-28">
        <PartnersSection mapLight />
      </section>

      <section id="subscription" className="mt-16 scroll-mt-28">
        <SubscriptionSection />
      </section>

      <section className="mt-10">
        <SectionTitle
          action={
            <Link
              href="/app/history"
              className="text-sm font-semibold text-[#48d87c]"
            >
              View all →
            </Link>
          }
        >
          Recent Washes
        </SectionTitle>
        {history.length === 0 ? (
          <EmptyState
            icon="🚿"
            title="No washes yet"
            body="Your completed washes will show up here."
          />
        ) : (
          <div className="overflow-hidden rounded-2xl bg-[#111a14] shadow-sm">
            {history.slice(0, 4).map((w) => (
              <div
                key={w.id}
                className="flex items-center justify-between border-b p-5 last:border-0"
              >
                <div>
                  <p className="font-bold">{w.partnerName}</p>
                  <p className="text-sm text-gray-400">{w.location}</p>
                </div>
                <div className="text-right">
                  <p className="text-sm font-semibold">{w.type}</p>
                  <p className="text-xs text-gray-500">{fmtDate(w.at)}</p>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="mt-10">
        <Link
          href="/app/support"
          className="flex items-center justify-between gap-4 rounded-2xl bg-[#111a14] p-5 shadow-sm"
        >
          <div>
            <p className="font-bold">🎧 Need help?</p>
            <p className="mt-1 text-sm text-gray-400">
              Report a problem with a wash, a payment or your account —
              and read our replies.
            </p>
          </div>
          <span className="shrink-0 font-bold text-[#48d87c]">Support →</span>
        </Link>
      </section>
    </section>
  );
}
