"use client";

/* /partner/support/[id] — a ticket this partner filed: the two-way
 * conversation with WashSMART Support (migration_044). */

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { currentPartnerSessionContext, currentUserId } from "@/lib/db/store";
import { TicketThread } from "@/components/ticket-thread";
import {
  addTicketMessage,
  getTicket,
  categoryLabel,
  listTicketMessages,
  type Ticket,
  type TicketMessage,
} from "@/lib/db/support";

const STATUS_STYLE: Record<string, string> = {
  open: "bg-yellow-500/15 text-yellow-400",
  investigating: "bg-blue-500/15 text-blue-400",
  resolved: "bg-green-500/15 text-green-400",
  closed: "bg-white/10 text-gray-400",
};

export default function PartnerTicketDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [messages, setMessages] = useState<TicketMessage[]>([]);
  const [denied, setDenied] = useState(false);

  useEffect(() => {
    (async () => {
      const ctx = await currentPartnerSessionContext().catch(() => null);
      if (!ctx || ctx.role !== "owner") {
        setDenied(true);
        return;
      }
      const uid = await currentUserId().catch(() => null);
      const t = await getTicket(id).catch(() => null);
      if (!t || !uid || t.subscriberId !== uid || t.partnerId !== ctx.partner.id) {
        setDenied(true);
        return;
      }
      setTicket(t);
      setMessages(await listTicketMessages(id).catch(() => []));
    })();
  }, [id]);

  const sendReply = async (body: string) => {
    await addTicketMessage({ ticketId: id, body, asAdmin: false });
    setMessages(await listTicketMessages(id).catch(() => []));
  };

  if (denied)
    return (
      <section className="mx-auto max-w-3xl py-8">
        <p className="text-gray-400">This ticket isn&apos;t available.</p>
      </section>
    );
  if (!ticket) return <p className="py-8 text-gray-400">Loading…</p>;

  return (
    <section className="mx-auto max-w-3xl py-8">
      <Link
        href="/partner/support"
        className="mb-5 inline-block text-sm font-semibold text-[#ffffff]"
      >
        ← Back
      </Link>
      <div className="flex items-start justify-between gap-3">
        <h1 className="text-2xl font-bold">{ticket.subject}</h1>
        <span
          className={`shrink-0 rounded-full px-3 py-1 text-xs font-bold ${
            STATUS_STYLE[ticket.status] ?? ""
          }`}
        >
          {ticket.status}
        </span>
      </div>
      <p className="mt-2 text-sm text-gray-400">
        {categoryLabel(ticket.category)}
      </p>
      <div className="mt-6">
        <TicketThread
          ticket={ticket}
          messages={messages}
          viewerRole="reporter"
          reporterLabel="You"
          onSend={sendReply}
          cardClass="bg-[#151515]"
          inputClass="border-white/10 bg-[#151515]"
          accentClass="bg-[#f5f5f5] text-[#0a0a0a]"
        />
      </div>
      <p className="mt-4 text-xs text-gray-500">
        Filed {new Date(ticket.createdAt).toLocaleString("en-NG")}.
        {ticket.resolvedAt &&
          ` Resolved ${new Date(ticket.resolvedAt).toLocaleString("en-NG")}.`}
      </p>
    </section>
  );
}
