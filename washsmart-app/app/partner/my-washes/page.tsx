"use client";

/* /partner/my-washes — the attendant's own washes for today
 * (migration_042). Names, service and time only: no amounts exist in
 * the data this page can reach. Owners land here only by typing the
 * URL — they get pointed at the full History instead. */

import { useEffect, useState } from "react";
import Link from "next/link";
import { EmptyState } from "@/components/ui";
import {
  currentPartnerSessionContext,
  fmtDate,
  fmtTime,
  staffMyWashesToday,
  type StaffWashToday,
} from "@/lib/db/store";

export default function MyWashesPage() {
  const [washes, setWashes] = useState<StaffWashToday[] | null>(null);
  const [isOwner, setIsOwner] = useState(false);

  useEffect(() => {
    (async () => {
      const ctx = await currentPartnerSessionContext();
      if (!ctx) return;
      if (ctx.role === "owner") {
        setIsOwner(true);
        setWashes([]);
        return;
      }
      setWashes(await staffMyWashesToday().catch(() => []));
    })();
  }, []);

  if (washes === null) {
    return (
      <section className="mx-auto max-w-3xl py-8">
        <p className="text-gray-400">Loading…</p>
      </section>
    );
  }

  if (isOwner) {
    return (
      <section className="mx-auto max-w-3xl py-8">
        <h1 className="text-3xl font-bold">My Washes</h1>
        <p className="mt-2 text-gray-400">
          This page is the attendant view — your own washes, with payouts
          and every attendant's scans, are in History.
        </p>
        <Link
          href="/partner/history"
          className="mt-6 inline-block rounded-full bg-[#ffffff] px-6 py-3 font-bold text-[#0a0a0a]"
        >
          Go to History →
        </Link>
      </section>
    );
  }

  return (
    <section className="mx-auto max-w-3xl py-8">
      <Link
        href="/partner/dashboard"
        className="mb-5 inline-block text-sm font-semibold text-[#ffffff]"
      >
        ← Back
      </Link>
      <h1 className="text-3xl font-bold">My Washes Today</h1>
      <p className="mt-2 text-gray-400">
        {washes.length === 0
          ? "Washes you scan today will appear here."
          : `${washes.length} wash${washes.length === 1 ? "" : "es"} scanned by you today.`}
      </p>

      {washes.length === 0 ? (
        <div className="mt-6">
          <EmptyState
            icon="🧾"
            title="No washes yet today"
            body="Scan a customer's QR and the wash will be recorded under your name."
            action={
              <Link
                href="/partner/scan"
                className="inline-block rounded-full bg-[#ffffff] px-6 py-3 font-bold text-[#0a0a0a] transition-all duration-200 hover:bg-[#d9d9d9]"
              >
                Scan Customer QR
              </Link>
            }
          />
        </div>
      ) : (
        <div className="mt-6 overflow-hidden rounded-2xl bg-[#151515] shadow-sm">
          {washes.map((t) => (
            <div
              key={t.id}
              className="flex items-center justify-between gap-3 border-b p-5 last:border-0"
            >
              <div className="min-w-0">
                <p className="truncate font-bold">{t.subscriberName}</p>
                <p className="text-sm text-gray-400">
                  {t.type} · {fmtDate(t.at)}, {fmtTime(t.at)}
                </p>
              </div>
              <span className="shrink-0 text-sm font-bold text-[#48d87c]">
                ✓ Recorded
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
