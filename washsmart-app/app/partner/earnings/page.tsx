"use client";

/* /partner/earnings — Earnings & Settlements.
 * Partners are NOT paid per wash. Verified washes accrue on the WashSMART
 * ledger, then each twice-monthly settlement nets them out (gross −
 * commission ± adjustments) and pays the partner by bank transfer. */

import { useEffect, useState } from "react";
import Link from "next/link";
import { Card } from "@/components/ui";
import {
  currentPartnerSession,
  fmtDate,
  fmtNaira,
  getPendingSettlement,
  lifetimeSettled,
  listSettlements,
} from "@/lib/db/store";
import type {
  Partner,
  PendingSettlement,
  Settlement,
} from "@/lib/db/types";
import {
  isVehicleClass,
  VEHICLE_CLASS_LABEL,
} from "@/lib/vehicle-class";

function fmtSigned(n: number): string {
  if (n > 0) return "+" + fmtNaira(n);
  if (n < 0) return "−" + fmtNaira(Math.abs(n));
  return fmtNaira(0);
}

const MONEY_FLOW: { title: string; body: string }[] = [
  {
    title: "Subscriber pays",
    body: "Customer buys a WashSMART plan (e.g. ₦15,000 Standard · 6 washes) — payment confirmed via Paystack.",
  },
  {
    title: "Wash is redeemed",
    body: "Subscriber scans their QR at your wash. Every redemption is written to the Wash Transaction Database.",
  },
  {
    title: "Earning accrues on your ledger",
    body: "Each verified wash adds one ledger line at the settlement rate for that car's category. Nothing is paid out yet.",
  },
  {
    title: "Twice-monthly settlement",
    body: "Settlements run twice a month: washes from the 1st–15th are paid around the 20th, and washes from the 16th–month-end around the 5th. WashSMART verifies the period's washes, checks for duplicate or fraudulent QR redemptions, applies refunds/disputes, deducts the WashSMART commission and produces your settlement statement.",
  },
  {
    title: "WashSMART pays you",
    body: "Settlement approved → bank transfer to your registered account. Paystack moves the money; WashSMART decides the amount.",
  },
];

const WHY_MONTHLY = [
  "Verify every completed wash before money moves",
  "Detect duplicate or fraudulent QR redemptions",
  "Account for refunds and disputes",
  "Calculate WashSMART's commission transparently",
  "Produce one clean settlement statement per cycle",
];

function BreakdownRow({
  label,
  value,
  strong,
  negative,
}: {
  label: string;
  value: string;
  strong?: boolean;
  negative?: boolean;
}) {
  return (
    <div className="flex items-center justify-between py-2">
      <p className={strong ? "font-bold" : "text-white/70"}>{label}</p>
      <p
        className={
          strong
            ? "text-lg font-bold text-[#65e28e]"
            : negative
              ? "font-semibold text-red-300"
              : "font-semibold"
        }
      >
        {value}
      </p>
    </div>
  );
}

export default function EarningsPage() {
  const [partner, setPartner] = useState<Partner | null>(null);
  const [pending, setPending] = useState<PendingSettlement | null>(null);
  const [past, setPast] = useState<Settlement[]>([]);
  const [lifetime, setLifetime] = useState({ washes: 0, paid: 0 });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setLoadError(null);
        const p = await currentPartnerSession();
        if (!p) throw new Error("No partner session found.");
        if (cancelled) return;
        setPartner(p);
        const [pend, pastRows, life] = await Promise.all([
          getPendingSettlement(p.id),
          listSettlements(p.id),
          lifetimeSettled(p.id),
        ]);
        if (cancelled) return;
        setPending(pend);
        setPast(pastRows);
        setLifetime(life);
      } catch {
        if (!cancelled)
          setLoadError("We couldn't load your earnings. Check your connection and try again.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  if (loadError) {
    return (
      <section className="py-8 text-center">
        <p className="font-bold text-red-300">{loadError}</p>
        <button
          onClick={() => setReloadKey((k) => k + 1)}
          className="mt-4 rounded-full bg-[#f5f5f5] px-6 py-3 font-bold text-[#0a0a0a]"
        >
          Try again
        </button>
      </section>
    );
  }
  if (!partner || !pending) {
    return <p className="py-8 text-gray-400">Loading…</p>;
  }

  return (
    <section className="mx-auto max-w-3xl py-8">
      <Link
        href="/partner/dashboard"
        className="mb-5 inline-block text-sm font-semibold text-[#ffffff]"
      >
        ← Back
      </Link>
      <h1 className="text-2xl font-bold sm:text-3xl">Earnings &amp; Settlements</h1>
      <p className="mt-2 text-gray-400">
        Verified washes accrue on your ledger and pay out in twice-monthly
        settlements — never per wash.
      </p>

      {/* Pending settlement — the live current cycle */}
      <Card className="mt-6 bg-[#101010] text-white">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm text-white/60">
              PENDING SETTLEMENT · {pending.period.toUpperCase()}
            </p>
            <p className="mt-1 break-words text-3xl font-bold text-[#65e28e] sm:text-4xl">
              {fmtNaira(pending.payable)}
            </p>
            <p className="mt-1 text-sm text-white/60">amount payable</p>
          </div>
          <span className="shrink-0 rounded-full bg-[#f5b942]/20 px-3 py-1 text-xs font-bold text-[#f5b942]">
            ⏳ Pending
          </span>
        </div>

        <div className="mt-4 divide-y divide-white/10 border-t border-white/10">
          <BreakdownRow
            label="Completed washes"
            value={String(pending.washes)}
          />
          <BreakdownRow
            label={`Gross earnings (${pending.washes} verified washes)`}
            value={fmtNaira(pending.gross)}
          />
          {(pending.byCategory ?? []).map((row) => (
            <BreakdownRow
              key={row.category}
              label={`· ${
                isVehicleClass(row.category)
                  ? VEHICLE_CLASS_LABEL[row.category]
                  : row.category
              } — ${row.washes} wash${row.washes === 1 ? "" : "es"}`}
              value={fmtNaira(row.gross)}
            />
          ))}
          {pending.washsmartFee > 0 && (
            <BreakdownRow
              label="WashSMART fees"
              value={fmtSigned(-pending.washsmartFee)}
              negative
            />
          )}
          <BreakdownRow
            label="Adjustments"
            value={fmtSigned(pending.adjustments)}
            negative={pending.adjustments < 0}
          />
          <div className="flex items-center justify-between py-3">
            <p className="font-bold">Amount payable</p>
            <p className="text-xl font-bold text-[#65e28e]">
              {fmtNaira(pending.payable)}
            </p>
          </div>
        </div>

        <p className="mt-2 text-sm text-white/60">
          Settlement date:{" "}
          <span className="font-bold text-white">
            {fmtDate(pending.settlementDate)}
          </span>
        </p>
        <Link
          href="/partner/settlements/current"
          className="mt-4 block rounded-full bg-[#f5f5f5] py-3 transition-all duration-200 hover:bg-[#d9d9d9] text-center font-bold text-[#0a0a0a]"
        >
          View Statement
        </Link>
        {pending.washes === 0 && (
          <p className="mt-3 text-center text-xs text-white/50">
            No verified washes this cycle yet — new scans will appear here
            automatically.
          </p>
        )}
      </Card>

      {/* Past settlements */}
      <h2 className="mt-10 text-xl font-bold">Past settlements</h2>
      {past.length === 0 ? (
        <Card className="mt-4">
          <p className="text-gray-400">
            No closed settlements yet. Your first payout will appear here after
            the first settlement cycle runs.
          </p>
        </Card>
      ) : (
        <div className="mt-4 space-y-4">
          {past.map((s) => (
            <Card key={s.id}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-[#48d87c]">
                    ✓ Settlement Paid
                  </p>
                  <p className="mt-1 text-3xl font-bold">
                    {fmtNaira(s.payable)}
                  </p>
                  <p className="mt-1 text-sm text-gray-400">
                    Paid to {s.bankName} •••• {s.bankLast4}
                  </p>
                  <p className="text-sm text-gray-400">
                    Reference:{" "}
                    <span className="break-all font-mono font-bold text-gray-200 [overflow-wrap:anywhere]">
                      {s.id}
                    </span>
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-[#ffffff]/10 px-3 py-1 text-xs font-bold text-[#48d87c]">
                  Paid
                </span>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-2 border-t pt-4 text-center min-[400px]:grid-cols-3">
                <div className="col-span-2 min-w-0 min-[400px]:col-span-1">
                  <p className="text-xs text-gray-500">Period</p>
                  <p className="text-sm font-bold">{s.period}</p>
                </div>
                <div>
                  <p className="text-xs text-gray-500">Washes</p>
                  <p className="text-sm font-bold">{s.washes}</p>
                </div>
                <div>
                  <p className="text-xs text-gray-500">Paid on</p>
                  <p className="text-sm font-bold">{fmtDate(s.paidAt!)}</p>
                </div>
              </div>
              <Link
                href={`/partner/settlements/${s.id}`}
                className="mt-4 block rounded-xl border-2 border-[#ffffff]/50 py-2.5 text-center text-sm font-bold text-[#ffffff]"
              >
                View Statement
              </Link>
            </Card>
          ))}
        </div>
      )}

      {/* Lifetime strip */}
      <Card className="mt-6">
        <div className="grid grid-cols-2 gap-4 text-center">
          <div>
            <p className="text-xs text-gray-500">LIFETIME SETTLED WASHES</p>
            <p className="mt-1 text-2xl font-bold">{lifetime.washes}</p>
          </div>
          <div>
            <p className="text-xs text-gray-500">LIFETIME PAID OUT</p>
            <p className="mt-1 text-2xl font-bold text-[#48d87c]">
              {fmtNaira(lifetime.paid)}
            </p>
          </div>
        </div>
      </Card>

      {/* How the money flows */}
      <h2 className="mt-10 text-xl font-bold">How WashSMART pays you</h2>
      <Card className="mt-4">
        <ol className="relative space-y-6 border-l-2 border-[#ffffff]/30 pl-6">
          {MONEY_FLOW.map((step, i) => (
            <li key={step.title} className="relative">
              <span className="absolute -left-[34px] flex h-6 w-6 items-center justify-center rounded-full bg-[#f5f5f5] text-xs font-bold text-[#0a0a0a]">
                {i + 1}
              </span>
              <p className="font-bold">{step.title}</p>
              <p className="mt-0.5 text-sm text-gray-400">{step.body}</p>
            </li>
          ))}
        </ol>
      </Card>

      <Card className="mt-4 bg-[#ffffff]/10">
        <p className="font-bold text-[#ffffff]">
          Why settlements — not instant payout
        </p>
        <ul className="mt-3 space-y-2">
          {WHY_MONTHLY.map((w) => (
            <li key={w} className="flex gap-2 text-sm text-gray-300">
              <span className="text-[#48d87c]">✓</span> {w}
            </li>
          ))}
        </ul>
      </Card>

      <p className="mt-6 text-xs text-gray-500">
        Demo figures — production settlements are calculated by WashSMART and
        paid via Paystack transfers to your registered bank account.{" "}
        <Link href="/partner/ledger" className="font-bold text-[#ffffff]">
          View full ledger →
        </Link>
      </p>
    </section>
  );
}
