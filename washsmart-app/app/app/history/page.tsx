"use client";

/* /app/history — subscriber wash history. */

import { useEffect, useState } from "react";
import Link from "next/link";
import { EmptyState, SectionTitle } from "@/components/ui";
import { fmtDate, listWashHistory } from "@/lib/db/store";
import type { WashTransaction } from "@/lib/db/types";

export default function HistoryPage() {
  const [history, setHistory] = useState<WashTransaction[]>([]);
  // m-3: distinguish "still loading" and "load failed" from a genuine
  // empty history — all three used to render "No washes yet".
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    (async () => {
      setLoading(true);
      setLoadError(false);
      try {
        setHistory(await listWashHistory());
      } catch {
        setLoadError(true);
      } finally {
        setLoading(false);
      }
    })();
  }, [loadAttempt]);

  return (
    <section className="mx-auto max-w-3xl px-5 py-8">
      <Link
        href="/app"
        className="mb-5 inline-block text-sm font-semibold text-[#48d87c]"
      >
        ← Back
      </Link>
      <SectionTitle>Wash History</SectionTitle>

      {loading ? (
        <p className="text-gray-400">Loading your washes…</p>
      ) : loadError ? (
        <div className="rounded-3xl bg-[#111a14] p-7 text-center shadow-sm">
          <p className="font-bold">Couldn&apos;t load your wash history.</p>
          <p className="mt-2 text-sm text-gray-400">
            Check your connection and try again.
          </p>
          <button
            onClick={() => setLoadAttempt((a) => a + 1)}
            className="mt-5 rounded-full bg-[#20a957] px-8 py-3 font-bold text-white transition-all duration-200 hover:bg-[#1a8a47]"
          >
            Try again
          </button>
        </div>
      ) : history.length === 0 ? (
        <EmptyState
          icon="🚿"
          title="No washes yet"
          body="Every wash redeemed with your subscription will appear here."
          action={
            <Link
              href="/app/partners"
              className="inline-block rounded-full bg-[#20a957] px-6 py-3 transition-all duration-200 hover:bg-[#1a8a47] font-bold text-white"
            >
              Find a Partner
            </Link>
          }
        />
      ) : (
        <div className="overflow-hidden rounded-2xl bg-[#111a14] shadow-sm">
          {history.map((w) => (
            <div
              key={w.id}
              className="flex items-center justify-between border-b p-5 last:border-0"
            >
              <div className="flex items-center gap-4">
                <div className="flex h-11 w-11 items-center justify-center rounded-full bg-[#20a957]/10 text-xl">
                  🚗
                </div>
                <div>
                  <p className="font-bold">{w.partnerName}</p>
                  <p className="text-sm text-gray-400">{w.location}</p>
                </div>
              </div>
              <div className="text-right">
                <p className="text-sm font-semibold">{w.type}</p>
                <p className="text-xs text-gray-500">{fmtDate(w.at)}</p>
                <Link
                  href={`/app/support/new?wash=${w.id}`}
                  className="mt-1 inline-block text-xs font-bold text-[#48d87c]"
                >
                  Report a problem
                </Link>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
