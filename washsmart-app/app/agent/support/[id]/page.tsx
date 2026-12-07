"use client";

/* /agent/support/[id] — a ticket this agent filed: the two-way
 * conversation with WashSMART Support (migration_044 thread). */

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { currentUserId } from "@/lib/db/store";
import { TicketThread } from "@/components/ticket-thread";
import {
  AGENT_TICKET_CATEGORIES,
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

const AGENT_KEYS = new Set(AGENT_TICKET_CATEGORIES.map((c) => c.key));

export default function AgentTicketDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [messages, setMessages] = useState<TicketMessage[]>([]);
  const [denied, setDenied] = useState(false);

  useEffect(() => {
    (async () => {
      const uid = await currentUserId().catch(() => null);
      const t = await getTicket(id).catch(() => null);
      if (!t || !uid || t.subscriberId !== uid || !AGENT_KEYS.has(t.category)) {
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
      <section className="mx-auto max-w-3xl">
        <p className="text-gray-400">This ticket isn&apos;t available.</p>
      </section>
    );
  if (!ticket) return <p className="text-gray-400">Loading…</p>;

  return (
    <section className="mx-auto max-w-3xl">
      <Link
        href="/agent/support"
        className="mb-5 inline-block text-sm font-semibold text-[#48d87c]"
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
          cardClass="bg-[#111a14]"
          inputClass="border-white/10 bg-[#111a14]"
          accentClass="bg-[#20a957] text-white"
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
