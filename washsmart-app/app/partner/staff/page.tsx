"use client";

/* /partner/staff — owner-only attendant management (migration_042).
 * Attendants sign in with the Partner ID + a PIN set here, scan and
 * record washes, and never see earnings, ledger or settlements.
 * Every wash an attendant scans is recorded under their name. */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { EmptyState } from "@/components/ui";
import {
  createPartnerStaff,
  currentPartnerSessionContext,
  fmtDate,
  listPartnerStaff,
  partnerStaffWashCounts,
  updatePartnerStaff,
  type PartnerStaffMember,
} from "@/lib/db/store";
import type { Partner } from "@/lib/db/types";

const pinOk = (p: string) => /^\d{4,6}$/.test(p);

export default function PartnerStaffPage() {
  const [partner, setPartner] = useState<Partner | null>(null);
  const [staff, setStaff] = useState<PartnerStaffMember[] | null>(null);
  const [counts, setCounts] = useState<
    Record<string, { today: number; total: number }>
  >({});
  const [error, setError] = useState<string | null>(null);

  // Add-attendant form
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [pin, setPin] = useState("");
  const [pin2, setPin2] = useState("");
  const [adding, setAdding] = useState(false);

  // Per-row PIN reset
  const [resetFor, setResetFor] = useState<string | null>(null);
  const [newPin, setNewPin] = useState("");
  const [newPin2, setNewPin2] = useState("");
  const [busyRow, setBusyRow] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState<string | null>(null);

  const load = useCallback(async (partnerId: string) => {
    const [list, c] = await Promise.all([
      listPartnerStaff(partnerId).catch(() => []),
      partnerStaffWashCounts(partnerId).catch(() => ({})),
    ]);
    setStaff(list);
    setCounts(c);
  }, []);

  useEffect(() => {
    (async () => {
      const ctx = await currentPartnerSessionContext();
      if (!ctx) return;
      setPartner(ctx.partner);
      await load(ctx.partner.id);
    })();
  }, [load]);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) return setError("Enter the attendant's name.");
    if (!pinOk(pin)) return setError("The PIN must be 4 to 6 digits.");
    if (pin !== pin2) return setError("The two PINs do not match.");
    setAdding(true);
    try {
      await createPartnerStaff(name.trim(), phone.trim(), pin);
      setName("");
      setPhone("");
      setPin("");
      setPin2("");
      if (partner) await load(partner.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add the attendant.");
    }
    setAdding(false);
  };

  const rowAction = async (
    member: PartnerStaffMember,
    action: "deactivate" | "reactivate" | "reset-pin"
  ) => {
    setError(null);
    if (action === "reset-pin") {
      if (!pinOk(newPin)) return setError("The new PIN must be 4 to 6 digits.");
      if (newPin !== newPin2) return setError("The two PINs do not match.");
    }
    setBusyRow(member.id);
    try {
      await updatePartnerStaff(
        member.id,
        action,
        action === "reset-pin" ? newPin : undefined
      );
      setResetFor(null);
      setNewPin("");
      setNewPin2("");
      setConfirmOff(null);
      if (partner) await load(partner.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update the attendant.");
    }
    setBusyRow(null);
  };

  if (!partner || staff === null) {
    return (
      <section className="mx-auto max-w-3xl py-8">
        <p className="text-gray-400">Loading…</p>
      </section>
    );
  }

  const inputCls =
    "mt-2 w-full rounded-xl border border-white/10 bg-[#0a0a0a] px-4 py-3 text-sm outline-none focus:border-[#ffffff]";

  return (
    <section className="mx-auto max-w-3xl py-8">
      <Link
        href="/partner/dashboard"
        className="mb-5 inline-block text-sm font-semibold text-[#ffffff]"
      >
        ← Back
      </Link>
      <h1 className="text-2xl font-bold sm:text-3xl">Attendants</h1>
      <p className="mt-2 text-gray-400">
        Attendants sign in with your Partner ID (
        <span className="font-mono font-bold text-gray-200">
          {partner.partnerId}
        </span>
        ) and their own PIN. They can scan and record washes — they never
        see earnings, the ledger or settlements. Every wash they scan is
        recorded under their name.
      </p>

      {error && (
        <p className="mt-4 rounded-xl bg-red-500/10 p-3 text-sm font-semibold text-red-300">
          {error}
        </p>
      )}

      <form
        onSubmit={add}
        className="mt-6 rounded-2xl bg-[#151515] p-6 shadow-sm"
      >
        <h2 className="text-lg font-bold">Add an attendant</h2>
        <label className="mt-4 block text-sm font-bold" htmlFor="staff-name">
          Full name
        </label>
        <input
          id="staff-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Chidi Okafor"
          className={inputCls}
        />
        <label className="mt-4 block text-sm font-bold" htmlFor="staff-phone">
          Phone number <span className="font-normal text-gray-500">(optional)</span>
        </label>
        <input
          id="staff-phone"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          placeholder="e.g. 0803 123 4567"
          className={inputCls}
        />
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="mt-4 block text-sm font-bold" htmlFor="staff-pin">
              PIN
            </label>
            <input
              id="staff-pin"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="4–6 digits"
              className={inputCls}
            />
          </div>
          <div>
            <label className="mt-4 block text-sm font-bold" htmlFor="staff-pin2">
              Confirm PIN
            </label>
            <input
              id="staff-pin2"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              value={pin2}
              onChange={(e) => setPin2(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="Repeat PIN"
              className={inputCls}
            />
          </div>
        </div>
        <p className="mt-2 text-xs text-gray-500">
          Each attendant needs a different PIN — the PIN is how the app
          knows who is scanning.
        </p>
        <button
          type="submit"
          disabled={adding}
          className="mt-5 w-full rounded-xl bg-[#f5f5f5] py-3.5 font-bold text-[#0a0a0a] disabled:opacity-60"
        >
          {adding ? "Adding…" : "Add Attendant"}
        </button>
      </form>

      <div className="mt-6">
        {staff.length === 0 ? (
          <EmptyState
            icon="🧑‍🔧"
            title="No attendants yet"
            body="Add your first attendant above — they will sign in with your Partner ID and their PIN, and scan washes under their own name."
          />
        ) : (
          <div className="overflow-hidden rounded-2xl bg-[#151515] shadow-sm">
            {staff.map((m) => {
              const c = counts[m.id] ?? { today: 0, total: 0 };
              return (
                <div key={m.id} className="border-b p-5 last:border-0">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-bold">
                        {m.name}{" "}
                        <span
                          className={`ml-1 rounded-full px-2 py-0.5 text-[11px] font-bold ${
                            m.active
                              ? "bg-[#48d87c]/15 text-[#48d87c]"
                              : "bg-red-500/15 text-red-300"
                          }`}
                        >
                          {m.active ? "ACTIVE" : "OFF"}
                        </span>
                      </p>
                      <p className="mt-0.5 text-sm text-gray-400">
                        {c.today} wash{c.today === 1 ? "" : "es"} today ·{" "}
                        {c.total} all time
                        {m.phone ? ` · ${m.phone}` : ""} · added{" "}
                        {fmtDate(m.createdAt)}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap gap-2">
                      {resetFor !== m.id && (
                        <button
                          onClick={() => {
                            setResetFor(m.id);
                            setNewPin("");
                            setNewPin2("");
                            setError(null);
                          }}
                          className="rounded-full border border-white/15 px-3 py-1.5 text-xs font-bold text-gray-200"
                        >
                          Reset PIN
                        </button>
                      )}
                      {m.active ? (
                        confirmOff === m.id ? (
                          <>
                            <button
                              onClick={() => rowAction(m, "deactivate")}
                              disabled={busyRow === m.id}
                              className="rounded-full bg-red-500 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-60"
                            >
                              {busyRow === m.id ? "…" : "Confirm switch off"}
                            </button>
                            <button
                              onClick={() => setConfirmOff(null)}
                              className="rounded-full border border-white/15 px-3 py-1.5 text-xs font-bold text-gray-200"
                            >
                              Keep
                            </button>
                          </>
                        ) : (
                          <button
                            onClick={() => setConfirmOff(m.id)}
                            className="rounded-full border border-red-400/40 px-3 py-1.5 text-xs font-bold text-red-300"
                          >
                            Switch off
                          </button>
                        )
                      ) : (
                        <button
                          onClick={() => rowAction(m, "reactivate")}
                          disabled={busyRow === m.id}
                          className="rounded-full border border-[#48d87c]/40 px-3 py-1.5 text-xs font-bold text-[#48d87c] disabled:opacity-60"
                        >
                          {busyRow === m.id ? "…" : "Reactivate"}
                        </button>
                      )}
                    </div>
                  </div>

                  {resetFor === m.id && (
                    <div className="mt-4 rounded-xl bg-[#0a0a0a] p-4">
                      <p className="text-sm font-bold">
                        New PIN for {m.name}
                      </p>
                      <div className="grid grid-cols-2 gap-3">
                        <input
                          type="password"
                          inputMode="numeric"
                          autoComplete="off"
                          value={newPin}
                          onChange={(e) =>
                            setNewPin(e.target.value.replace(/\D/g, "").slice(0, 6))
                          }
                          placeholder="New PIN"
                          className={inputCls}
                        />
                        <input
                          type="password"
                          inputMode="numeric"
                          autoComplete="off"
                          value={newPin2}
                          onChange={(e) =>
                            setNewPin2(e.target.value.replace(/\D/g, "").slice(0, 6))
                          }
                          placeholder="Confirm PIN"
                          className={inputCls}
                        />
                      </div>
                      <p className="mt-2 text-xs text-gray-500">
                        They will be signed out everywhere and must sign in
                        with the new PIN.
                      </p>
                      <div className="mt-3 flex gap-2">
                        <button
                          onClick={() => rowAction(m, "reset-pin")}
                          disabled={busyRow === m.id}
                          className="rounded-full bg-[#f5f5f5] px-4 py-2 text-xs font-bold text-[#0a0a0a] disabled:opacity-60"
                        >
                          {busyRow === m.id ? "Saving…" : "Save new PIN"}
                        </button>
                        <button
                          onClick={() => setResetFor(null)}
                          className="rounded-full border border-white/15 px-4 py-2 text-xs font-bold text-gray-200"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
