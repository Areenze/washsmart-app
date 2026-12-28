"use client";

/* /agent/support/new — a field agent files a support ticket. */

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { currentUserId } from "@/lib/db/store";
import { createTicket, AGENT_TICKET_CATEGORIES } from "@/lib/db/support";

export default function NewAgentTicketPage() {
  const router = useRouter();
  const [category, setCategory] = useState("login_access");
  const [subject, setSubject] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!subject.trim()) {
      setError("Please give the issue a short subject.");
      return;
    }
    setBusy(true);
    try {
      const uid = await currentUserId();
      if (!uid) throw new Error("Session expired. Please sign in again.");
      await createTicket({
        subscriberId: uid,
        partnerId: null,
        category,
        subject,
        description,
      });
      router.push("/agent/support");
    } catch (err: any) {
      setError(err.message ?? "Could not file the ticket.");
      setBusy(false);
    }
  };

  return (
    <section className="mx-auto max-w-xl">
      <Link
        href="/agent/support"
        className="mb-5 inline-block text-sm font-semibold text-[#48d87c]"
      >
        ← Back
      </Link>
      <h1 className="text-2xl font-bold sm:text-3xl">Contact WashSMART</h1>
      <p className="mt-2 text-gray-400">
        Account access, a partner you recruited, commission questions — the
        WashSMART team will pick it up.
      </p>

      <form onSubmit={submit} className="mt-6 space-y-4">
        <div>
          <label className="mb-1.5 block text-sm font-semibold" htmlFor="acat">
            Issue type
          </label>
          <select
            id="acat"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="w-full rounded-xl border border-white/10 bg-[#111a14] px-4 py-3"
          >
            {AGENT_TICKET_CATEGORIES.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-semibold" htmlFor="asubj">
            Subject
          </label>
          <input
            id="asubj"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="e.g. A centre I referred isn't showing on my dashboard"
            className="w-full rounded-xl border border-white/10 bg-[#111a14] px-4 py-3"
          />
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-semibold" htmlFor="adesc">
            Details
          </label>
          <textarea
            id="adesc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={5}
            placeholder="What happened, when, and which partner if relevant…"
            className="w-full rounded-xl border border-white/10 bg-[#111a14] px-4 py-3"
          />
        </div>
        {error && <p className="text-sm text-red-400">{error}</p>}
        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-xl bg-[#20a957] py-4 font-bold text-white disabled:opacity-60"
        >
          {busy ? "Filing…" : "File Ticket"}
        </button>
      </form>
    </section>
  );
}
