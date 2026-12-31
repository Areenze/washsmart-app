"use client";

/* /partner shell — guards the session, shows partner header + nav.
 *
 * Two roles (migration_042): the OWNER sees the full portal incl. all
 * money views and the Staff page; an ATTENDANT sees only Dashboard,
 * Scan and My Washes, and is redirected away from every other section
 * (the database independently refuses them the money data — the nav
 * split is the visible half of the same rule). */

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { BrandLink } from "@/components/ui";
import NotificationBell from "@/components/notification-bell";
import PullToRefresh from "@/components/pull-to-refresh";
import {
  currentPartnerSessionContextStrict,
  markAttendantLoginMode,
  partnerLogout,
  type PartnerSessionContext,
} from "@/lib/db/store";

const OWNER_PRIMARY_TABS = [
  { href: "/partner/dashboard", label: "Dashboard" },
  { href: "/partner/scan", label: "Scan" },
  { href: "/partner/history", label: "History" },
];
const OWNER_MORE_TABS = [
  { href: "/partner/earnings", label: "Earnings" },
  { href: "/partner/ledger", label: "Ledger" },
  { href: "/partner/reviews", label: "Reviews" },
  { href: "/partner/support", label: "Support" },
  { href: "/partner/staff", label: "Staff" },
  { href: "/partner/profile", label: "Profile" },
];

const ATTENDANT_TABS = [
  { href: "/partner/dashboard", label: "Dashboard" },
  { href: "/partner/scan", label: "Scan" },
  { href: "/partner/my-washes", label: "My Washes" },
];
/* Sections an attendant session may open at all (verify is the scan
 * flow's second half). Anything else bounces to their dashboard. */
const ATTENDANT_ALLOWED = [
  "/partner/dashboard",
  "/partner/scan",
  "/partner/verify",
  "/partner/my-washes",
];

// Pages that render outside the partner shell (own header, no session needed).
const PUBLIC_PARTNER_PATHS = [
  "/partner",
  "/partner/forgot-password",
  "/partner/reset-password",
];

export default function PartnerShell({ children }: { children: ReactNode }) {
  const rawPathname = usePathname();
  // Role door (partner.washsmart.ng): the browser path is short
  // ("/", "/dashboard", …) while proxy.ts rewrites into /partner/*.
  // Normalise so public-page and tab checks work on both hosts —
  // without this the shell header rendered above the login page.
  const pathname =
    rawPathname === "/"
      ? "/partner"
      : rawPathname.startsWith("/partner")
        ? rawPathname
        : `/partner${rawPathname}`;
  const router = useRouter();
  const [ctx, setCtx] = useState<PartnerSessionContext | null | undefined>(
    undefined
  );
  const [moreOpen, setMoreOpen] = useState(false);

  // Close the mobile "More" dropdown whenever the route changes.
  useEffect(() => {
    setMoreOpen(false);
  }, [pathname]);

  // Tri-state per check: context (authed), null (definitely no session),
  // undefined (transient failure — keep previous state). A network blip must
  // never bounce a logged-in partner to the login page mid-shift.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let c: PartnerSessionContext | null | undefined;
      try {
        c = (await currentPartnerSessionContextStrict()) ?? null;
      } catch {
        c = undefined;
      }
      if (cancelled || c === undefined) return;
      setCtx(c);
      if (c === null && !PUBLIC_PARTNER_PATHS.includes(pathname))
        router.replace("/partner");
      if (
        c !== null &&
        c.role === "attendant" &&
        !ATTENDANT_ALLOWED.includes(pathname)
      )
        router.replace("/partner/dashboard");
    })();
    return () => {
      cancelled = true;
    };
  }, [pathname, router]);

  if (PUBLIC_PARTNER_PATHS.includes(pathname)) {
    return <>{children}</>;
  }

  if (ctx === null) return null; // redirecting to login

  if (ctx === undefined) {
    return (
      <main className="min-h-screen bg-[#0a0a0a]">
        <p className="p-8 text-gray-400">Loading…</p>
      </main>
    );
  }

  const partner = ctx?.partner ?? null;

  /* Suspended partners get no portal (Mm, 2026-12-31: suspended test
   * partner Shyne Car Wash could still log in and see earnings).
   * Suspension already removed them from the directory and redeem_wash
   * refuses them; the shell now closes the visible half too — no
   * dashboard, scan, earnings or staff pages until re-approved. */
  if (partner && partner.partnerStatus !== "approved") {
    return (
      <main className="flex min-h-screen items-center justify-center bg-[#0a0a0a] px-6">
        <section className="w-full max-w-md rounded-3xl border border-white/10 bg-[#111] p-8 text-center">
          <p className="text-sm font-bold uppercase tracking-widest text-amber-300">
            Partner account suspended
          </p>
          <h1 className="mt-3 text-2xl font-extrabold text-white">
            {partner.name}
          </h1>
          <p className="mt-3 text-gray-400">
            This partner account is not active, so the portal, QR scanning
            and earnings are unavailable. If you believe this is a mistake,
            contact WashSMART support.
          </p>
          <a
            href="mailto:support@washsmart.ng"
            className="mt-5 block font-bold text-[#48d87c]"
          >
            support@washsmart.ng
          </a>
          <button
            onClick={async () => {
              await partnerLogout();
              router.replace("/partner");
            }}
            className="mt-6 w-full rounded-full bg-[#f5f5f5] px-6 py-3 font-bold text-[#0a0a0a]"
          >
            Log out
          </button>
        </section>
      </main>
    );
  }

  const isAttendant = ctx?.role === "attendant";
  const primaryTabs = isAttendant ? ATTENDANT_TABS : OWNER_PRIMARY_TABS;
  const moreTabs = isAttendant ? [] : OWNER_MORE_TABS;

  const logout = async () => {
    // For an attendant this is the till switch: land back on the login
    // page with the Attendant tab open, so the next attendant's scans
    // are stamped with THEIR name, not the previous person's.
    if (ctx?.role === "attendant") markAttendantLoginMode();
    await partnerLogout();
    router.replace("/partner");
  };

  const moreActive = moreTabs.some((t) => t.href === pathname);
  const tabClass = (active: boolean) =>
    active
      ? "whitespace-nowrap border-b-2 border-[#ffffff] px-1.5 py-3 text-[13px] font-bold text-[#ffffff] sm:px-3 sm:text-sm"
      : "whitespace-nowrap border-b-2 border-transparent px-1.5 py-3 text-[13px] font-semibold text-gray-400 hover:text-[#f2f2f2] sm:px-3 sm:text-sm";

  return (
    <div className="flex min-h-screen w-full min-w-0 flex-col bg-[#0a0a0a] text-[#f2f2f2] [overflow-x:clip]">
      <PullToRefresh />
      <header className="border-b bg-[#151515] px-3 py-4 sm:px-5">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            <BrandLink responsive />
            <span className="ml-1 hidden rounded-md bg-[#ffffff]/15 px-2 py-1 text-[10px] font-bold tracking-[0.14em] text-[#ffffff] sm:inline-block">
              PARTNER PORTAL
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 sm:gap-3">
            <div className="hidden text-right sm:block">
              <p className="text-sm font-bold">
                {isAttendant
                  ? (ctx?.staffName ?? "Attendant")
                  : (partner?.name ?? "Partner")}
              </p>
              <p className="text-xs text-gray-400">
                {isAttendant
                  ? `Attendant · ${partner?.name ?? "Partner"}`
                  : "Partner App"}
              </p>
            </div>
            {!isAttendant && (
              <NotificationBell audience="partner" href="/partner/notifications" />
            )}
            <button
              onClick={logout}
              className="whitespace-nowrap rounded-full border border-white/10 px-3 py-2 text-xs font-bold text-gray-400 sm:px-4"
            >
              {isAttendant ? "Switch attendant" : "Log out"}
            </button>
          </div>
        </div>
      </header>

      <nav className="sticky top-0 z-10 border-b border-white/5 bg-[#151515]/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl gap-0.5 overflow-x-auto px-2 sm:gap-2 sm:px-5">
          {primaryTabs.map((t) => (
            <Link key={t.href} href={t.href} className={tabClass(pathname === t.href)}>
              {t.label}
            </Link>
          ))}
          {moreTabs.map((t) => (
            <Link
              key={t.href}
              href={t.href}
              className={`hidden md:block ${tabClass(pathname === t.href)}`}
            >
              {t.label}
            </Link>
          ))}

          {/* Mobile only: the remaining sections live in this dropdown. */}
          {moreTabs.length > 0 && (
            <div className="relative ml-auto md:hidden">
              <button
                onClick={() => setMoreOpen((o) => !o)}
                aria-expanded={moreOpen}
                className={`h-full ${tabClass(moreActive)}`}
              >
                More <span aria-hidden>{moreOpen ? "▴" : "▾"}</span>
              </button>
              {moreOpen && (
                <>
                  <button
                    aria-hidden
                    tabIndex={-1}
                    className="fixed inset-0 z-10 cursor-default"
                    onClick={() => setMoreOpen(false)}
                  />
                  <div className="absolute right-0 z-20 mt-1 w-52 overflow-hidden rounded-2xl border border-white/10 bg-[#1c1c1c] py-2 shadow-2xl">
                    {moreTabs.map((t) => (
                      <Link
                        key={t.href}
                        href={t.href}
                        onClick={() => setMoreOpen(false)}
                        className={
                          pathname === t.href
                            ? "block bg-white/10 px-4 py-3 text-sm font-bold text-white"
                            : "block px-4 py-3 text-sm font-semibold text-gray-300 hover:bg-white/5"
                        }
                      >
                        {t.label}
                      </Link>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </nav>

      <div className="mx-auto w-full min-w-0 max-w-7xl flex-1 px-4 sm:px-5">{children}</div>
    </div>
  );
}
