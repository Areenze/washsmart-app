"use client";

/* Shared support-ticket conversation (migration_044): the reporter's
 * opening report, then the two-way thread, then a reply box. Used by
 * the admin ticket page, the subscriber ticket page and the partner
 * ticket page — each passes its own card/input classes so the thread
 * matches the surface it sits on. */

import { useState } from "react";
import type { Ticket, TicketMessage } from "@/lib/db/support";

function when(iso: string): string {
  return new Date(iso).toLocaleString("en-NG", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function TicketThread({
  ticket,
  messages,
  viewerRole,
  reporterLabel,
  onSend,
  cardClass = "bg-[#111a14]",
  inputClass = "border-white/10 bg-[#0a0f0c]",
  accentClass = "bg-[#20a957] text-white",
}: {
  ticket: Ticket;
  messages: TicketMessage[];
  /** Who is looking: decides which side of the thread is "you". */
  viewerRole: "reporter" | "admin";
  /** Display name for the reporter (e.g. their name, or "You"). */
  reporterLabel: string;
  onSend: (body: string) => Promise<void>;
  cardClass?: string;
  inputClass?: string;
  accentClass?: string;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const closed = ticket.status === "closed";
  const canReply = viewerRole === "admin" || !closed;

  const send = async () => {
    const body = draft.trim();
    if (!body || sending) return;
    setSending(true);
    setError("");
    try {
      await onSend(body);
      setDraft("");
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Could not send. Try again."
      );
    } finally {
      setSending(false);
    }
  };

  const bubble = (
    key: string,
    author: string,
    at: string,
    body: string,
    mine: boolean
  ) => (
    <div
      key={key}
      className={`rounded-2xl p-4 ${
        mine ? "bg-[#20a957]/10" : cardClass
      }`}
    >
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-xs font-bold uppercase tracking-wide text-gray-400">
          {author}
        </p>
        <p className="shrink-0 text-xs text-gray-500">{when(at)}</p>
      </div>
      <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed">
        {body || "No details provided."}
      </p>
    </div>
  );

  return (
    <div>
      <div className="space-y-3">
        {bubble(
          "opening",
          reporterLabel,
          ticket.createdAt,
          ticket.description,
          viewerRole === "reporter"
        )}
        {messages.map((m) =>
          bubble(
            m.id,
            m.authorRole === "admin" ? "WashSMART Support" : reporterLabel,
            m.createdAt,
            m.body,
            (viewerRole === "admin") === (m.authorRole === "admin")
          )
        )}
      </div>

      {canReply ? (
        <div className="mt-4">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={3}
            placeholder={
              viewerRole === "admin"
                ? "Reply to the reporter — they are notified and can answer here."
                : "Add more detail or reply to Support…"
            }
            className={`w-full rounded-xl border px-4 py-3 text-sm ${inputClass}`}
          />
          {error && <p className="mt-1 text-sm text-red-400">{error}</p>}
          <button
            onClick={send}
            disabled={sending || !draft.trim()}
            className={`mt-2 rounded-full px-5 py-2 text-sm font-bold disabled:opacity-50 ${accentClass}`}
          >
            {sending ? "Sending…" : "Send reply"}
          </button>
        </div>
      ) : (
        <p className="mt-4 text-sm text-gray-500">
          This report is closed. If you still need help, please open a new
          report.
        </p>
      )}
    </div>
  );
}
