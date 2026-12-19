"use client";

/* /agent/support — the field agent's own support tickets. Agents had
 * no in-app route to WashSMART before this; everything went through
 * the founder informally. */

import { useEffect, useState } from "react";
import Link from "next/link";
import { currentUserId } from "@/lib/db/store";
import {
  AGENT_TICKET_CATEGORIES,
  categoryLabel,
  listMyTickets,
  type Ticket,
} from "@/lib/db/support";

const STATUS_STYLE: Record<string, string> = {
  open: "bg-amber-500/15 text-amber-300",
  investigating: "bg-blue-500/15 text-blue-300",
  resolved: "bg-[#20a957]/15 text-[#48d87c]",
  closed: "bg-gray-500/15 text-gray-400",
};

const AGENT_KEYS = new Set(AGENT_TICKET_CATEGORIES.map((c) => c.key));

export default function AgentSupportPage() {
  const [tickets, setTickets] = useState<Ticket[] | null>(null);

  useEffect(() => {
    (async () => {
      const uid = await currentUserId().catch(() => null);
      if (!uid) {
        setTickets([]);
        return;
      }
      const all = await listMyTickets(uid).catch(() => []);
      // Only tickets filed from the agent door (an agent may also hold
      // a subscriber account — those tickets live in the subscriber app).
      setTickets(all.filter((t) => AGENT_KEYS.has(t.category)));
    })();
  }, []);

  return (
    <section className="mx-auto max-w-3xl">
      <Link
        href="/agent/dashboard"
        className="mb-5 inline-block text-sm font-semibold text-[#48d87c]"
      >
        ← Back
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold sm:text-3xl">Support</h1>
          <p className="mt-2 text-gray-400">
            Tickets you filed with the WashSMART team.
          </p>
        </div>
        <Link
          href="/agent/support/new"
          className="rounded-full bg-[#20a957] px-5 py-2.5 font-bold text-white"
        >
          + New Ticket
        </Link>
      </div>

      {tickets === null ? (
        <p className="mt-6 text-gray-400">Loading…</p>
      ) : tickets.length === 0 ? (
        <div className="mt-6 rounded-3xl bg-[#111a14] p-8 text-center">
          <p className="font-bold">No tickets yet</p>
          <p className="mt-2 text-sm text-gray-400">
            Sign-in trouble, a partner who isn&apos;t showing, commission
            questions — file them here and we&apos;ll respond.
          </p>
        </div>
      ) : (
        <div className="mt-6 space-y-3">
          {tickets.map((t) => (
            <Link
              key={t.id}
              href={`/agent/support/${t.id}`}
              className="block rounded-3xl bg-[#111a14] p-5"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate font-bold">{t.subject}</p>
                  <p className="mt-1 text-xs text-gray-500">
                    {categoryLabel(t.category)} ·{" "}
                    {new Date(t.createdAt).toLocaleDateString("en-NG", {
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                    })}
                  </p>
                </div>
                <span
                  className={`shrink-0 rounded-full px-3 py-1 text-xs font-bold ${
                    STATUS_STYLE[t.status] ?? STATUS_STYLE.open
                  }`}
                >
                  {t.status}
                </span>
              </div>
              {t.description && (
                <p className="mt-2 text-sm text-gray-300">{t.description}</p>
              )}
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}
