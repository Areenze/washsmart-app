"use client";

/* /partner/notifications — the partner's notification center. */

import { useEffect, useState } from "react";
import Link from "next/link";
import { EmptyState } from "@/components/ui";
import { currentUserId } from "@/lib/db/store";
import {
  listNotifications,
  markAllRead,
  markRead,
  type Notification,
} from "@/lib/db/notifications";

const KIND_ICON: Record<string, string> = {
  wash_redeemed: "🚗",
  settlement_approved: "📋",
  settlement_paid: "💸",
  announcement: "📢",
};

export default function PartnerNotificationsPage() {
  const [items, setItems] = useState<Notification[] | null>(null);

  const load = async () => {
    const uid = await currentUserId().catch(() => null);
    if (!uid) {
      setItems([]);
      return;
    }
    setItems(await listNotifications(uid, 30, "partner").catch(() => []));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const readAll = async () => {
    const uid = await currentUserId().catch(() => null);
    if (!uid) return;
    try {
      await markAllRead(uid, "partner");
      setItems((prev) => (prev ?? []).map((n) => ({ ...n, read: true })));
    } catch {
      await load();
    }
  };

  // Opening a notification marks it read (previously the click only
  // navigated, so the badge never moved).
  const openOne = (n: Notification) => {
    if (n.read) return;
    markRead(n.id).catch(() => {});
    setItems((prev) =>
      (prev ?? []).map((x) => (x.id === n.id ? { ...x, read: true } : x))
    );
  };

  if (items === null) return <p className="py-8 text-gray-400">Loading…</p>;

  return (
    <section className="mx-auto max-w-2xl py-8">
      <Link
        href="/partner/dashboard"
        className="mb-5 inline-block text-sm font-semibold text-[#ffffff]"
      >
        ← Back
      </Link>
      <div className="flex items-center justify-between">
        <h1 className="text-3xl font-bold">Notifications</h1>
        {items.some((n) => !n.read) && (
          <button
            onClick={readAll}
            className="text-sm font-bold text-[#ffffff]"
          >
            Mark all read
          </button>
        )}
      </div>

      {items.length === 0 ? (
        <div className="mt-6">
          <EmptyState
            icon="🔔"
            title="You're all caught up"
            body="Wash redemptions, settlement approvals and payouts will appear here."
          />
        </div>
      ) : (
        <div className="mt-6 space-y-2">
          {items.map((n) => {
            const inner = (
              <div
                className={`flex gap-3 rounded-2xl p-4 ${
                  n.read ? "bg-[#151515]" : "bg-[#ffffff]/10"
                }`}
              >
                <span className="text-2xl">{KIND_ICON[n.kind] ?? "🔔"}</span>
                <div className="min-w-0 flex-1">
                  <p className="font-bold">{n.title}</p>
                  {n.body && (
                    <p className="mt-1 text-sm text-gray-400">{n.body}</p>
                  )}
                  <p className="mt-1 text-xs text-gray-500">
                    {new Date(n.createdAt).toLocaleString("en-NG", {
                      day: "numeric",
                      month: "short",
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                  </p>
                </div>
              </div>
            );
            return n.link ? (
              <Link
                key={n.id}
                href={n.link.startsWith("/") && !n.link.startsWith("//") && !n.link.includes("\\") ? n.link : "#"}
                className="block"
                onClick={() => openOne(n)}
              >
                {inner}
              </Link>
            ) : (
              <div key={n.id}>{inner}</div>
            );
          })}
        </div>
      )}
    </section>
  );
}
